"""No network, hardware, provider credentials or real app launches."""

import asyncio
import threading
from contextlib import asynccontextmanager
from types import SimpleNamespace
from unittest.mock import Mock

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient
from starlette.websockets import WebSocketDisconnect

from openjarvis.server import live
from openjarvis.tools.displays import Display

types = pytest.importorskip("google.genai.types")

EXTERNAL = Display(10, 0, 0, 1920, 1080, main=True)
BUILTIN = Display(20, -1470, 0, 1470, 956, builtin=True)


class FakeSession:
    def __init__(self):
        self.media = []
        self.replies = []
        self.responded = threading.Event()
        self.events = asyncio.Queue()
        self.closed = False

    async def send_realtime_input(self, **packet):
        self.media.append(packet)
        if "video" in packet:
            self.events.put_nowait(types.LiveServerMessage(
                server_content={"interrupted": True}
            ))

    async def send_tool_response(self, function_responses):
        self.replies.extend(function_responses)
        self.responded.set()

    async def receive(self):
        yield await self.events.get()

    def request(self, tool="open_app", **args):
        self.events.put_nowait(types.LiveServerMessage(
            tool_call={"function_calls": [{"id": "call1", "name": tool, "args": args}]}
        ))


@pytest.fixture
def desktop(monkeypatch):
    fake = FakeSession()

    @asynccontextmanager
    async def connect(screen, pair=None):
        fake.config = live._config(screen, pair)
        try:
            yield fake
        finally:
            fake.closed = True

    monkeypatch.setattr(live, "_TOKEN", "test")
    monkeypatch.setattr(live, "_connect", connect)
    monkeypatch.setattr(live, "_frame", Mock(return_value=b"jpeg"))
    monkeypatch.setattr(live, "_execute", Mock(return_value=SimpleNamespace(
        success=True, content="Opened Calculator."
    )))
    monkeypatch.setattr("openjarvis.tools.screen._has_screen_permission", lambda: True)
    app = FastAPI()
    app.state.config = SimpleNamespace(engine=SimpleNamespace(disabled_cloud_providers=[]))
    app.include_router(live.router)
    client = TestClient(app, client=("127.0.0.1", 8000), headers={
        "host": "127.0.0.1:8000", "origin": "tauri://localhost",
    })
    with client:
        yield client, fake


def test_denies_foreign_origins_and_missing_token(desktop):
    client, fake = desktop
    with pytest.raises(WebSocketDisconnect):
        with client.websocket_connect("/v1/live", headers={"origin": "https://example.org"}):
            pytest.fail("foreign website connected")
    with client.websocket_connect("/v1/live") as ws:
        ws.send_json({"mode": "screen"})
        assert ws.receive()["code"] == 1008
    live._frame.assert_not_called()
    assert not fake.closed


@pytest.mark.parametrize("mode", ["screen", "both"])
def test_screen_denial_stops_before_connecting_and_leaves_voice_available(
    desktop, monkeypatch, mode,
):
    client, fake = desktop
    permission = Mock(return_value=False)
    monkeypatch.setattr("openjarvis.tools.screen._has_screen_permission", permission)
    with client.websocket_connect("/v1/live") as ws:
        ws.send_json({"mode": mode, "token": "test"})
        error = ws.receive_json()
        assert error["type"] == "error"
        assert "Aplicaciones" in error["message"]
        assert ws.receive()["type"] == "websocket.close"
    assert not fake.closed
    with client.websocket_connect("/v1/live") as ws:
        ws.send_json({"mode": "voice", "token": "test"})
        assert ws.receive_json()["type"] == "ready"
    permission.assert_called_once_with()
    live._frame.assert_not_called()


def test_duplex_audio_and_screen(desktop):
    client, fake = desktop
    fake.events.put_nowait(types.LiveServerMessage(server_content={"model_turn": {
        "parts": [{"inline_data": {"mime_type": "audio/pcm;rate=24000", "data": b"voice"}}]
    }}))
    with client.websocket_connect("/v1/live") as ws:
        ws.send_json({"mode": "screen", "token": "test"})
        assert ws.receive_json()["type"] == "ready"
        assert ws.receive_bytes() == b"voice"
        live._frame.assert_not_called()
        ws.send_bytes(b"\x01\x00")
        assert ws.receive_json()["type"] == "interrupt"
        assert fake.media[0]["audio"].mime_type == "audio/pcm;rate=16000"
        assert fake.media[1]["video"].data == b"jpeg"
        live._frame.assert_called_once_with(None)
    assert fake.closed


def test_both_sends_one_frame_with_the_layout_of_the_pair(desktop, monkeypatch):
    client, fake = desktop
    monkeypatch.setattr(live.displays, "active_displays", lambda: [EXTERNAL, BUILTIN])
    with client.websocket_connect("/v1/live") as ws:
        ws.send_json({"mode": "both", "token": "test"})
        assert ws.receive_json()["type"] == "ready"
        live._frame.assert_not_called()
        ws.send_bytes(b"\x01\x00")
        assert ws.receive_json()["type"] == "interrupt"
        live._frame.assert_called_once_with(live._pair_layout())
        assert [m["video"].data for m in fake.media if "video" in m] == [b"jpeg"]
        prompt = fake.config["system_instruction"]
        assert "built-in screen" in prompt and "external monitor" in prompt


@pytest.mark.parametrize("active", [[], [EXTERNAL], [EXTERNAL, BUILTIN, Display(3, 0, 1080, 800, 600)]])
def test_both_requires_exactly_two_active_screens(desktop, monkeypatch, active):
    client, fake = desktop
    monkeypatch.setattr(live.displays, "active_displays", lambda: active)
    with client.websocket_connect("/v1/live") as ws:
        ws.send_json({"mode": "both", "token": "test"})
        assert "dos pantallas" in ws.receive_json()["message"]
    live._frame.assert_not_called()
    assert not fake.closed


def test_pair_change_aborts_before_sending(monkeypatch):
    original = [EXTERNAL, BUILTIN]
    snapshots = Mock(side_effect=[original, original, [EXTERNAL]])
    monkeypatch.setattr(live.displays, "active_displays", snapshots)
    monkeypatch.setattr(live.subprocess, "run", Mock())
    with pytest.raises(live.LiveError, match="Cambiaron las pantallas"):
        live._frame(live._pair_layout())


@pytest.mark.parametrize("allow", [True, False])
def test_action_requires_one_specific_approval(desktop, allow):
    client, fake = desktop
    fake.request(app="la calculadora")
    with client.websocket_connect("/v1/live") as ws:
        ws.send_json({"mode": "voice", "token": "test"})
        assert ws.receive_json()["type"] == "ready"
        prompt = ws.receive_json()
        assert prompt["type"] == "confirm"
        ws.send_json({"allow": True, "id": "stale"})
        ws.send_bytes(b"\x00\x01")
        ws.send_json({"allow": allow, "id": prompt["id"]})
        if allow:
            assert ws.receive_json()["type"] == "running"
        assert ws.receive_json()["type"] == "idle"
    assert fake.media[0]["audio"].data == b"\x00\x01"
    assert fake.replies[0].response["success"] is allow
    if allow:
        live._execute.assert_called_once_with("open_app", "la calculadora")
    else:
        live._execute.assert_not_called()
    live._frame.assert_not_called()


def test_voice_only_rejects_screen_control(desktop):
    client, fake = desktop
    fake.request("computer_task", task="clic")
    with client.websocket_connect("/v1/live") as ws:
        ws.send_json({"mode": "voice", "token": "test"})
        assert ws.receive_json()["type"] == "ready"
        ws.send_bytes(b"\x00\x01")
        assert fake.responded.wait(2)
    live._execute.assert_not_called()
    live._frame.assert_not_called()
    assert not fake.replies[0].response["success"]


def test_disconnect_cancels_approval(desktop):
    client, fake = desktop
    fake.request("computer_task", task="Escribe 12 + 18 en la calculadora")
    with client.websocket_connect("/v1/live") as ws:
        ws.send_json({"mode": "screen", "token": "test"})
        assert ws.receive_json()["type"] == "ready"
        assert ws.receive_json()["type"] == "confirm"
    assert fake.closed
    live._execute.assert_not_called()


def test_sdk_accepts_config():
    parsed = types.LiveConnectConfig(**live._config(True))
    assert len(parsed.tools[0].function_declarations) == 2
    assert len(live._config(False)["tools"][0]["function_declarations"]) == 1


def test_barge_in_keeps_approval_but_explicit_cancellation_revokes_it(desktop):
    client, fake = desktop
    fake.request("computer_task", task="Abre una hoja en Numbers")
    with client.websocket_connect("/v1/live") as ws:
        ws.send_json({"mode": "screen", "token": "test"})
        assert ws.receive_json()["type"] == "ready"
        prompt = ws.receive_json()
        ws.send_bytes(b"\x01\x00")
        assert ws.receive_json()["type"] == "interrupt"
        client.portal.call(fake.events.put_nowait, types.LiveServerMessage(
            tool_call_cancellation={"ids": ["call1"]}
        ))
        assert ws.receive_json()["type"] == "idle"
        ws.send_json({"allow": True, "id": prompt["id"]})
    live._execute.assert_not_called()
    assert not fake.replies


def test_sdk_serializes_nonblocking_audio_and_video(monkeypatch):
    import json

    from google.genai import live as sdk

    sent = []

    class Socket:
        async def send(self, packet):
            sent.append(json.loads(packet))

        async def recv(self, **kwargs):
            return b'{"setupComplete":{}}'

    @asynccontextmanager
    async def local_socket(*args, **kwargs):
        yield Socket()

    monkeypatch.setattr(sdk, "ws_connect", local_socket)
    monkeypatch.setattr(live, "_load_keys", lambda: {"GEMINI_API_KEY": "fake"})

    async def run():
        async with live._connect(True) as session:
            await session.send_realtime_input(
                audio=types.Blob(data=b"mic", mime_type="audio/pcm;rate=16000")
            )
            await session.send_realtime_input(
                video=types.Blob(data=b"frame", mime_type="image/jpeg")
            )
            await live.Bridge(None, session, True).respond(
                types.FunctionCall(id="a", name="open_app"), True, "ok"
            )

    asyncio.run(run())
    assert "NON_BLOCKING" in str(sent[0]["setup"]["tools"])
    assert "audio/pcm;rate=16000" in str(sent[1])
    assert "image/jpeg" in str(sent[2])
    assert "WHEN_IDLE" in str(sent[3])
