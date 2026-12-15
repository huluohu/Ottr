"""One disposable hosted runner. Only emit allowlisted numeric observations."""
import json
import os
from pathlib import Path
import statistics
import subprocess
import sys

ROOT = Path(os.environ["RUNNER_TEMP"])
BOX = ROOT / "synthetic"
BOX.mkdir(exist_ok=True)
DATA = Path.home() / "Library/Application Support/com.ottr.app.measurement"
os.umask(0o077)


def typed(text, interval=100):
    return dict(type="type", text=text, intervalMs=interval)


def key(name, *mods):
    return dict(type="press", key=name, mods=list(mods))


def wait(ms):
    return dict(type="wait", ms=ms)


def capture(label):
    return dict(type="capture", label=label)


def prediction(enabled):
    return dict(type="prediction", value="on" if enabled else "off")


def prompt():
    return dict(type="waitFor", event="prompt-start", timeoutMs=15000)


def run(label, steps, pkg="C", shell="zsh", hosts=None, timeout=80, extra=None):
    case = ROOT / label
    case.mkdir()
    scenario, result = case / "scenario.json", case / "result.json"
    scenario.write_text(json.dumps(dict(version=1, steps=steps, hosts=hosts or [])))
    env = {k: os.environ[k] for k in ("HOME", "PATH", "TMPDIR", "USER", "LOGNAME", "LANG") if k in os.environ}
    env.update(SHELL="/bin/"+shell, ZDOTDIR=str(BOX), HISTFILE=str(BOX/".history"),
               PYTHON_HISTORY=str(BOX/".python_history"), OTTR_DRIVER_SCENARIO=str(scenario),
               OTTR_DRIVER_RESULT=str(result))
    env.update(extra or {})
    with (case/"app.log").open("wb") as log:
        try:
            status = subprocess.run([ROOT/pkg/"ottr"], cwd=BOX, env=env, stdout=log,
                                    stderr=subprocess.STDOUT, timeout=timeout).returncode
        except subprocess.TimeoutExpired:
            status = "timeout"
    log = (case/"app.log").read_text(errors="replace")
    data = json.loads(result.read_text()) if result.exists() else {}
    e = data.get("env", {})
    isolated = (e.get("identifier") == DATA.name and e.get("dataDir") == str(DATA)
                and e.get("keychainService") == "ottr.dev.measurement")
    errors = str(data.get("errors", []))
    print(label, json.dumps(dict(exit=status, isolated=isolated, finished=bool(data.get("finishedAt")),
          vault="background init ok" in log, steps=len(data.get("steps") or []),
          promptTimeout="prompt-start" in errors, keys=len(data.get("keystrokes") or []),
          renders=len(data.get("renders") or []), cols=e.get("cols"), rows=e.get("rows"))), flush=True)
    if status or not isolated or not data.get("finishedAt") or data.get("errors"):
        raise RuntimeError("driver did not complete cleanly")
    return data


def probe():
    from paired import seed
    run("initialize", [dict(type="openLocal"), wait(500)])
    print("synthetic seed", seed(), flush=True)
    steps = [dict(type="openLocal"), prediction(True), wait(800), capture("start"),
             typed("ech"), capture("prefix"), typed("o wa"), wait(500), capture("hint")]
    a = run("probe", steps)
    cs = a["captures"]
    ks = [k for k in a["keystrokes"] if k["t0"] >= cs[0]["at"]]
    gaps = [y["t0"]-x["t0"] for x,y in zip(ks,ks[1:])]
    counts = {t: sum(k[t] is not None for k in ks) for t in ("t4","t5","t6","t7","p2","p3","p4")}
    print("FRAME_PROBE", json.dumps(dict(osc133=a["milestones"]["a1"], gaps=gaps,
          present=counts, decorationFrames=len(a.get("decorationFrames") or []),
          prefixLength=len(cs[1]["ghost"] or ""), historyReady=a["milestones"]["h1"],
          expectedGhost=cs[-1]["ghost"]=="rmup",
          times=[[k[t] for t in ("t0","t4","t5","t7","p2","p3","p4")] for k in ks])), flush=True)
    assert a["milestones"]["a1"] is not None and len(ks)==7 and a["renders"]
    assert all(counts[t]==7 for t in ("t4","t5","t6","t7"))
    assert counts["p3"] and counts["p4"] and a["decorationFrames"] and cs[1]["ghost"]
    assert cs[-1]["ghost"]=="rmup"
    assert 80 <= statistics.median(gaps) <= 120


if __name__ == "__main__":
    probe()
