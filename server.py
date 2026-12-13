"""
YORINEX signaling server (FastAPI + WebSockets).

It only relays WebRTC signaling (offer / answer / ICE candidates / media state)
between peers in the same room. No media ever touches this server.
Run locally:  uvicorn server:app --reload --port 8000
"""
import asyncio
import json
from fastapi import FastAPI, WebSocket, WebSocketDisconnect
from fastapi.middleware.cors import CORSMiddleware

MAX_PARTICIPANTS = 4      # mesh WebRTC stays smooth up to 4
GRACE_SECONDS = 15        # keep a dropped peer's slot so it can silently rejoin

app = FastAPI(title="YORINEX Signaling")
app.add_middleware(CORSMiddleware, allow_origins=["*"], allow_methods=["*"], allow_headers=["*"])

# rooms[room_id][peer_id] = {"ws": WebSocket | None, "name": str, "drop": asyncio.Task | None}
rooms: dict[str, dict[str, dict]] = {}


@app.get("/")
@app.get("/health")
async def health():
    return {"app": "YORINEX", "status": "ok", "rooms": len(rooms)}


async def send(ws: WebSocket | None, msg: dict):
    if ws is None:
        return
    try:
        await ws.send_text(json.dumps(msg))
    except Exception:
        pass  # socket already gone; disconnect handler cleans up


async def broadcast(room_id: str, msg: dict, exclude: str | None = None):
    for pid, peer in list(rooms.get(room_id, {}).items()):
        if pid != exclude:
            await send(peer["ws"], msg)


async def drop_after_grace(room_id: str, peer_id: str):
    """Remove a peer only if it does not reconnect within the grace period."""
    await asyncio.sleep(GRACE_SECONDS)
    room = rooms.get(room_id)
    if room and peer_id in room and room[peer_id]["ws"] is None:
        del room[peer_id]
        await broadcast(room_id, {"type": "peer-left", "id": peer_id})
        if not room:
            rooms.pop(room_id, None)


@app.websocket("/ws")
async def ws_endpoint(ws: WebSocket):
    await ws.accept()
    room_id = peer_id = None
    try:
        while True:
            msg = json.loads(await ws.receive_text())
            kind = msg.get("type")

            if kind == "ping":
                await send(ws, {"type": "pong"})

            elif kind == "join":
                room_id = str(msg["room"])[:64]
                peer_id = str(msg["id"])[:32]
                name = str(msg.get("name", "Guest"))[:40]
                room = rooms.setdefault(room_id, {})
                existing = room.get(peer_id)
                resumed = existing is not None

                if not resumed and len(room) >= MAX_PARTICIPANTS:
                    await send(ws, {"type": "full"})
                    room_id = peer_id = None
                    continue

                if resumed:  # same client reconnecting: take over its slot
                    if existing.get("drop"):
                        existing["drop"].cancel()
                    old = existing["ws"]
                    if old is not None and old is not ws:
                        try:
                            await old.close()
                        except Exception:
                            pass
                    existing.update(ws=ws, name=name, drop=None)
                else:
                    room[peer_id] = {"ws": ws, "name": name, "drop": None}

                peers = [{"id": pid, "name": p["name"]} for pid, p in room.items()
                         if pid != peer_id and p["ws"] is not None]
                await send(ws, {"type": "joined", "resumed": resumed, "peers": peers})
                if not resumed:
                    await broadcast(room_id, {"type": "peer-joined", "id": peer_id, "name": name}, exclude=peer_id)

            elif kind == "leave" and room_id and peer_id:
                room = rooms.get(room_id, {})
                entry = room.pop(peer_id, None)
                if entry and entry.get("drop"):
                    entry["drop"].cancel()
                await broadcast(room_id, {"type": "peer-left", "id": peer_id})
                if not room:
                    rooms.pop(room_id, None)
                room_id = peer_id = None

            elif room_id and peer_id and msg.get("to"):
                # offer / answer / candidate / state / need-restart -> relay to target
                target = rooms.get(room_id, {}).get(msg["to"])
                if target:
                    msg["from"] = peer_id
                    await send(target["ws"], msg)

    except (WebSocketDisconnect, json.JSONDecodeError, KeyError):
        pass
    finally:
        room = rooms.get(room_id or "")
        if room and peer_id in room and room[peer_id]["ws"] is ws:
            room[peer_id]["ws"] = None
            room[peer_id]["drop"] = asyncio.create_task(drop_after_grace(room_id, peer_id))
