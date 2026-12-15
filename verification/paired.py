"""Hosted-only paired samples. No terminal lines or application logs are exported."""
import ctypes as ct
import hashlib
import json
import os
from pathlib import Path
import secrets
import sqlite3
import math
import subprocess
import sys
import time

from probe import DATA, ROOT, capture, key, prediction, prompt, run, typed, wait

assert os.environ.get("GITHUB_ACTIONS") == "true" and sys.platform=="darwin"
LOCAL = [dict(type="openLocal")]
SSH = LOCAL + [dict(type="openSsh", host="loop"), prompt()]
SHIFT = key("ArrowRight", "shift")
CLEAR = [key("a","ctrl"), key("k","ctrl"), wait(200)]
HOST = dict(name="loop", address="127.0.0.1", port=2222, username="synthetic",
            credential=dict(kind="password", envVar="OTTR_DRIVER_LOCAL_TEST"))
AUTH = {"OTTR_DRIVER_LOCAL_TEST": secrets.token_urlsafe(32)}
RESULTS = []
FAIL = []


def report(name, **fields):
    row = dict(name=name, **fields)
    RESULTS.append(row)
    print("METRIC", json.dumps(row), flush=True)
    with (ROOT/"metrics.jsonl").open("a") as out:
        print(json.dumps(row), file=out)


def display():
    cg = ct.CDLL("/System/Library/Frameworks/CoreGraphics.framework/CoreGraphics")
    cg.CGMainDisplayID.restype = ct.c_uint32
    d = cg.CGMainDisplayID()
    cg.CGDisplayCopyDisplayMode.argtypes = [ct.c_uint32]
    cg.CGDisplayCopyDisplayMode.restype = ct.c_void_p
    m = cg.CGDisplayCopyDisplayMode(d)
    cg.CGDisplayModeGetRefreshRate.argtypes = [ct.c_void_p]
    cg.CGDisplayModeGetRefreshRate.restype = ct.c_double
    hz = cg.CGDisplayModeGetRefreshRate(m) if m else 0
    return [cg.CGDisplayPixelsWide(d), cg.CGDisplayPixelsHigh(d), hz or None]


def swap(pkg):
    assert DATA.name=="com.ottr.app.measurement" and not DATA.is_symlink() and DATA.is_dir()
    subprocess.run(["security", "delete-generic-password", "-s", "ottr.dev.measurement",
                    "-a", "master_key"], check=True, capture_output=True)
    DATA.rename(ROOT/("before-"+pkg))
    for i in range(2):
        run(pkg+"-init-"+str(i), LOCAL+[wait(350)], pkg)


def texts():
    # 48 segments, 669 printable keys per state. A mix of prefixes and misses.
    prefixes = ["git status", "echo alpha", "git log", "echo beta", "pwd",
                "ls -la", "echo gamma", "echo red"]
    return [(prefixes[i%len(prefixes)]+" "+str(i).zfill(2)+"xxxxxxxx")[:13 if i<3 else 14]
            for i in range(48)]


def seed():
    db = DATA/"vault.db"
    assert db.is_file() and not db.is_symlink()
    commands = ["echo sample "+str(i) for i in range(10200-4-36)]
    commands += [s+" done" for i,s in enumerate(texts()) if i%4!=3]
    commands += ["echo warmup", "echo edge"+"x"*300, "git checkout main status", "git checkout main"]
    assert len(commands)==10200
    with sqlite3.connect(db) as con:
        con.execute("INSERT OR REPLACE INTO settings(key,value) VALUES('history.limit','1000000')")
        con.execute("DELETE FROM history WHERE session_id='generated'")
        con.executemany("INSERT INTO history(host_id,command,cwd,exit_code,session_id,ts) VALUES(NULL,?,NULL,0,'generated',?)",
                        [(s,1700000000+i) for i,s in enumerate(commands)])
        assert con.execute("SELECT count(*) FROM history WHERE session_id='generated'").fetchone()[0]==10200
    return hashlib.sha256("\n".join(commands).encode()).hexdigest()


def q(values, p=.95):
    v=sorted(values)
    return v[math.ceil(len(v)*p)-1] if v else None


def group(a, enabled):
    ks=[k for k in a["keystrokes"] if k["category"]=="printable" and k["predictionEnabled"]==enabled]
    seq={k["seq"] for k in ks}
    rs=[r for r in a["renders"] if r["seq"] in seq]
    full=sum(r["start"]==0 and r["end"]==a["env"]["rows"]-1 for r in rs)
    gaps=[y["t0"]-x["t0"] for x,y in zip(ks,ks[1:]) if y["seq"]==x["seq"]+1]
    summary=dict(n=len(ks),matched=sum(k["t7"] is not None for k in ks)/len(ks),
                 fullRatio=full/len(rs) if rs else None, interval50=q(gaps,.5), interval95=q(gaps),
                 outside20=sum(abs(d-100)>20 for d in gaps)/len(gaps),frames=len(rs),full=full,
                 appeared=sum(k["candidate"]["appeared"] for k in ks))
    for t in ("t4","t5","t7","p4"):
        v=[k[t]-k["t0"] for k in ks if k[t] is not None and (t!="p4" or k["candidate"]["appeared"])]
        summary[t]=[len(v),q(v,.5),q(v)]
    return summary


def perform(label, steps, pkg, kind, timeout=80):
    ssh=kind=="ssh"
    return run(label, (SSH if ssh else LOCAL)+steps, pkg,
               "bash" if kind=="bash" else "zsh", [HOST] if ssh else None,
               timeout, AUTH if ssh else None)


def measure(pkg, kind):
    label=pkg+"-"+kind
    digest=seed()
    steps=[prediction(True),wait(450),capture("start")]
    assert sum(map(len,texts()))==669
    for i,text in enumerate(texts()):
        for enabled in (True,False):
            steps += [prediction(enabled),typed(text),wait(200),capture(str(i))]+CLEAR
    load=os.getloadavg()[0]
    a=perform(label,steps,pkg,kind,330)
    on,off=[group(a,v) for v in (True,False)]
    dims=[a["env"]["cols"],a["env"]["rows"]]
    valid=all(g["n"]==669 and g["t4"][0]==669 and g["t7"][0]>=660 and
              g["outside20"]<.2 and g["frames"] for g in (on,off))
    valid=bool(valid and on["p4"][0] and not off["appeared"])
    def delta(t):
        return on[t][2]-off[t][2] if on[t][0] and off[t][0] else None
    delta4,delta7=delta("t4"),delta("t7")
    screen=display()
    if pkg=="C":
        partner=next((r for r in RESULTS if r["name"]=="A-"+kind),None)
        valid=bool(valid and partner and partner["valid"] and partner["dims"]==dims
                   and partner["display"]==screen and partner["seed"]==digest)
    report(label,seed=digest,dims=dims,display=screen,load=[load,os.getloadavg()[0]],
           on=on,off=off,delta4=delta4,delta7=delta7,valid=valid,
           passed=valid and on["p4"][2]<=150 and delta4<=2 and delta7<=16)
    if not valid or (pkg=="C" and not RESULTS[-1]["passed"]):
        FAIL.append(label)


def interactions(kind):
    seed()
    cases = {
        "cold": [typed("echo wa")],
        "repeat": [typed("echo wa")],
        "none": [typed("zzzzzzq")],
        "middle": [typed("ls"),key("a","ctrl"), wait(200),typed("c")],
        "edge": [typed("echo ed")],
        "escape": [typed("echo wa")],
        "insert": [dict(type="aiInsert",text="echo wa")],
    }
    for name, setup in cases.items():
        steps=[prediction(True)]+setup+[wait(400),capture("before")]
        if name=="repeat":
            steps += [SHIFT,SHIFT]
        elif name=="escape":
            steps += [key("Escape")]
        elif name!="insert":
            steps += [SHIFT]
        label=kind+"-"+name
        a=perform(label,steps+[wait(450),capture("after")],"C",kind)
        b,c=a["captures"]
        keys=[k for k in a["keystrokes"] if k["t0"]>=b["at"]]
        writes=sum(k["t4"] is not None for k in keys)
        accepted=sum(k["candidate"]["accepted"] for k in keys)
        same=b["lines"]==c["lines"]
        hint=b["ghost"] or ""
        ends=c["lines"][-1].endswith
        if name=="cold":
            ok=hint=="rmup" and ends("echo warmup") and len(keys)==1 and writes==accepted==1
        elif name=="repeat":
            ok=hint=="rmup" and ends("echo warmup") and len(keys)==2 and writes==accepted==1
        elif name=="escape":
            ok=hint=="rmup" and same and not c["ghost"] and not accepted
        elif name=="insert":
            ok=ends("echo wa") and same
        else:
            condition=(0<len(hint)<302 and ("ge"+"x"*300).startswith(hint)) if name=="edge" else not hint
            ok=condition and same and len(keys)==1 and not writes and not accepted
            if name=="middle":
                ok=ok and ends("cls")
        report(label,passed=ok,hintLength=len(hint),unchanged=same,writes=writes,
               accepted=accepted,keys=len(keys),afterHint=bool(c["ghost"]),historyReady=a["milestones"]["h1"],
               firstKey=a["keystrokes"][0]["t0"] if a["keystrokes"] else None)
        if not ok:
            FAIL.append(label)


def focus():
    a=perform("focus",[prediction(True),wait(500),typed("echo wa"),wait(300),capture("first"),
              dict(type="focus",tab=0),wait(400),capture("local"),
              dict(type="focus",tab=1),wait(400),capture("again"),
              dict(type="openSsh",host="loop"),prompt(),wait(400),capture("new"),
              SHIFT,wait(300),capture("last")],"C","ssh")
    b,l,r,n,c=a["captures"]
    ok=(b["sessionId"]==r["sessionId"] and len({b["sessionId"],l["sessionId"],n["sessionId"]})==3
        and b["ghost"]=="rmup" and not l["ghost"] and not n["ghost"]
        and n["lines"]==c["lines"] and a["keystrokes"][-1]["t4"] is None)
    report("focus-new-session",passed=ok,restoredHint=bool(r["ghost"]))
    if not ok:
        FAIL.append("focus")


def slow():
    (ROOT/"slow").touch()
    try:
        cmd="git ch"
        for enabled in (False, True):
            label="delayed-"+str(enabled)
            steps=[prediction(enabled),wait(800),capture("initial")]
            for i,ch in enumerate(cmd):
                steps += [typed(ch,0),wait(60),capture(str(i)),wait(440)]
            steps += [capture("before")]
            if enabled:
                steps += [SHIFT,wait(450),capture("accepted"),typed(" st",500),capture("continued")]
            a=perform(label,steps,"C","ssh")
            ks=a["keystrokes"][:len(cmd)]
            cs=a["captures"]
            delays=[k["t5"]-k["t0"] for k in ks if k["t5"] is not None]
            gaps=[y["t0"]-x["t0"] for x,y in zip(ks,ks[1:])]
            k=ks[-1]
            c=cs[len(cmd)]
            early=(c["ghost"]=="eckout main" and c["lines"][-1].endswith(cmd[:-1])
                   and c["at"]<k["t5"] and k["p2"] is not None and k["p2"]<=c["at"])
            first=min((r["at"] for r in a["renders"] if r["seq"]==k["seq"]
                       and k["p2"] is not None and r["at"]>=k["p2"]),default=None)
            ok=len(delays)==len(cmd) and 140<=q(delays,.5)<=200 and all(470<x<550 for x in gaps)
            if enabled:
                ok=ok and early and cs[-2]["lines"][-1].endswith("git checkout main") and cs[-1]["ghost"]=="atus"
            report(label,passed=ok,echo=delays,gaps=gaps,early=early,capture=c["at"],firstRenderAfterP2=first,
                   times={t:k[t] for t in ("t0","p2","t5","t7","p3","p4")})
            if not ok:
                FAIL.append(label)
    finally:
        (ROOT/"slow").unlink()


def attempt(label, fn, *args):
    try:
        fn(*args)
    except Exception as exc:
        report(label+"-issue",error=type(exc).__name__)
        FAIL.append(label)


def check_sshd():
    # Configuration test only. Never start the system service.
    tmp=ROOT/"sshd-test"
    tmp.mkdir(mode=0o700)
    subprocess.run(["ssh-keygen","-q","-t","ed25519","-N","","-f",str(tmp/"host")],
                   capture_output=True,check=True)
    conf=tmp/"config"
    conf.write_text(f"ListenAddress 127.0.0.1\nPort 2222\nHostKey {tmp}/host\nPidFile {tmp}/pid\n"
                    "PasswordAuthentication no\nKbdInteractiveAuthentication no\nPermitRootLogin no\n")
    r=subprocess.run(["/usr/sbin/sshd","-t","-f",str(conf)],capture_output=True)
    report("sshd-config-test",code=r.returncode)
    (tmp/"host").unlink()


def main():
    report("host",display=display())
    server=subprocess.Popen([sys.executable,Path(__file__).with_name("fixture.py")],
                            env=dict(RUNNER_TEMP=str(ROOT),PATH=os.environ["PATH"],**AUTH),
                            stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL)
    try:
        for _ in range(100):
            if (ROOT/"ready").exists() or server.poll() is not None:
                break
            time.sleep(.1)
        loop=(ROOT/"ready").exists() and server.poll() is None
        report("loopback",listening=loop)
        if not loop:
            FAIL.append("ssh")
        for pkg in ("A","C"):
            swap(pkg)
            for kind in (["zsh","bash","ssh"] if loop else ["zsh","bash"]):
                attempt(pkg+"-"+kind,measure,pkg,kind)
        attempt("zsh-interaction",interactions,"zsh")
        if loop:
            attempt("ssh-interaction",interactions,"ssh")
            attempt("focus",focus)
            attempt("slow",slow)
    finally:
        if server.poll() is None:
            server.terminate()
            server.wait(timeout=10)
        if any("ssh" in x for x in FAIL):
            attempt("sshd",check_sshd)
        report("summary",failed=FAIL)
    if FAIL:
        raise SystemExit(1)


if __name__=="__main__":
    main()
