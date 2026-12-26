"""원본 SVG를 격리 headless Chrome으로 PNG/ICNS로 렌더해. 사용자 창은 열지 않아."""
import asyncio
import base64
import hashlib
import json
import subprocess
import tempfile
from pathlib import Path

import websockets
from PIL import Image

ROOT = Path(__file__).resolve().parents[1]
ICONS = ROOT / "src-tauri/icons"
CHROME = Path("/Applications/Google Chrome.app/Contents/MacOS/Google Chrome")


async def render():
    source = (ICONS / "noteweave.svg").read_text()
    assert all(word not in source.lower() for word in ["<script", "href=", "<image", "<foreignobject"])
    evidence = ROOT / ".cache/icons"
    evidence.mkdir(parents=True, exist_ok=True)
    folder = Path(tempfile.mkdtemp(prefix="render-", dir=evidence))
    profile = folder / "profile"
    with (folder / "chrome.log").open("wb") as log:
        process = subprocess.Popen([
            str(CHROME), "--headless=new", "--disable-background-networking",
            "--disable-component-update", "--disable-default-apps", "--no-first-run",
            "--no-default-browser-check", "--remote-debugging-port=0",
            f"--user-data-dir={profile}", "about:blank",
        ], stdout=log, stderr=log)
        try:
            port_file = profile / "DevToolsActivePort"
            for _ in range(200):
                if port_file.exists():
                    break
                assert process.poll() is None, "격리 renderer가 준비 전에 종료됐어"
                await asyncio.sleep(.05)
            port, endpoint = port_file.read_text().splitlines()[:2]
            async with websockets.connect(f"ws://127.0.0.1:{port}{endpoint}", max_size=20*1024*1024) as ws:
                sequence = 0

                async def call(method, params=None, session=None):
                    nonlocal sequence
                    sequence += 1
                    request = dict(id=sequence, method=method, params=params or {})
                    if session:
                        request["sessionId"] = session
                    await ws.send(json.dumps(request))
                    while True:
                        reply = json.loads(await ws.recv())
                        if reply.get("id") == sequence:
                            assert "error" not in reply, reply
                            return reply.get("result", {})

                target = await call("Target.createTarget", dict(url="about:blank"))
                attached = await call("Target.attachToTarget", dict(targetId=target["targetId"], flatten=True))
                session = attached["sessionId"]
                await call("Page.enable", session=session)
                await call("Network.enable", session=session)
                await call("Network.emulateNetworkConditions", dict(offline=True, latency=0, downloadThroughput=0, uploadThroughput=0), session)
                frame = (await call("Page.getFrameTree", session=session))["frameTree"]["frame"]["id"]
                await call("Page.setDocumentContent", dict(frameId=frame, html=f"<!doctype html><style>html,body{{margin:0;overflow:hidden;background:transparent}}svg{{display:block;width:100vw;height:100vh}}</style>{source}"), session)
                await call("Emulation.setDefaultBackgroundColorOverride", dict(color=dict(r=0,g=0,b=0,a=0)), session)
                renders = {}
                for size in [16, 32, 64, 128, 256, 512, 1024]:
                    await call("Emulation.setDeviceMetricsOverride", dict(width=size,height=size,deviceScaleFactor=1,mobile=False), session)
                    await call("Runtime.evaluate", dict(expression="new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)))",awaitPromise=True), session)
                    shot = await call("Page.captureScreenshot", dict(format="png", clip=dict(x=0,y=0,width=size,height=size,scale=1)), session)
                    data = base64.b64decode(shot["data"])
                    path = folder / f"icon-{size}.png"
                    path.write_bytes(data)
                    with Image.open(path) as image:
                        assert image.size == (size,size) and image.mode == "RGBA"
                        assert image.getextrema()[3] == (0,255)
                    renders[size] = data
                await call("Browser.close")
            process.wait(timeout=15)
        finally:
            if process.poll() is None:
                process.terminate()
                process.wait(timeout=15)
    iconset = folder / "NoteWeave.iconset"
    iconset.mkdir()
    for size in [16,32,128,256,512]:
        (iconset/f"icon_{size}x{size}.png").write_bytes(renders[size])
        (iconset/f"icon_{size}x{size}@2x.png").write_bytes(renders[size*2])
    subprocess.run(["/usr/bin/iconutil","--convert","icns","--output",str(ICONS/"noteweave.icns"),str(iconset)],check=True)
    for name,size in [("32x32.png",32),("128x128.png",128),("128x128@2x.png",256),("noteweave.png",1024)]:
        (ICONS/name).write_bytes(renders[size])
    record={"sourceSha256":hashlib.sha256(source.encode()).hexdigest(),"renderer":subprocess.check_output([str(CHROME),"--version"],text=True).strip(),"visibleWindows":False,"network":"offline", "sizes":list(renders),"files":{p.name:hashlib.sha256(p.read_bytes()).hexdigest() for p in ICONS.iterdir() if p.suffix in {".png",".icns"} and p.name!="probe-placeholder.png"}}
    (folder/"receipt.json").write_text(json.dumps(record,indent=2)+"\n")
    print(json.dumps(record))


asyncio.run(render())
