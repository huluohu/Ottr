// danger.ts 单元测试（Task 8 骨架 + Task 13 分级完善）：
// 多行判定、危险规则命中、红黄绿分档、T10 挂账死分支（fork 炸弹错标
// disk-write）清理回归、fix 1/5 分离旗标（rm -r -f）漏报修复与词典键存在性。
import { describe, expect, it } from "vitest";
import zhCN from "../i18n/zh-CN.json";
import enUS from "../i18n/en-US.json";
import {
  DANGER_RULES,
  InputDangerWatch,
  assessPaste,
  classify,
  commandStarts,
  isMultiline,
  nestedCommandLines,
  scanDanger,
} from "./danger";
// 跨语言共享用例表：前端断言 jsLevel、Rust 断言 rustClass（同一批命令两边
// 必须同结论）——两侧语义漂了就是安全洞（前端标红、后端当只读 → 自动档会
// 直接执行前端标红的命令）。
import dangerCases from "./dangerCases.json";

describe("isMultiline", () => {
  it("LF / CRLF / CR 均算多行", () => {
    expect(isMultiline("ls\npwd")).toBe(true);
    expect(isMultiline("ls\r\npwd")).toBe(true);
    expect(isMultiline("ls\rpwd")).toBe(true);
  });
  it("单行/空串不是多行", () => {
    expect(isMultiline("ls -la")).toBe(false);
    expect(isMultiline("")).toBe(false);
  });
});

describe("scanDanger（规则表面）", () => {
  it("递归强删命中 recursive-delete", () => {
    const f = scanDanger("rm -rf /tmp/x");
    expect(f.map((x) => x.kind)).toContain("recursive-delete");
  });
  it("磁盘直写命中 disk-write（dd of=/dev/…）", () => {
    const f = scanDanger("dd if=iso.img of=/dev/sda");
    expect(f.map((x) => x.kind)).toContain("disk-write");
  });
  it("fork 炸弹命中 fork-bomb", () => {
    const f = scanDanger(":(){ :|:& };:");
    expect(f.map((x) => x.kind)).toContain("fork-bomb");
  });
  it("git push --force 命中 force-push", () => {
    const f = scanDanger("git push --force origin main");
    expect(f.map((x) => x.kind)).toContain("force-push");
  });
  it("普通命令不误报", () => {
    expect(scanDanger("ls -la && tail -f app.log")).toEqual([]);
    expect(scanDanger("rm build/one-file.o")).toEqual([]);
  });
});

describe("recursive-delete 分离旗标（fix 1/5 I-2：token 序列判定）", () => {
  // 2026-12-06 起递归强删**普通目录**是 yellow；受保护目标（系统目录 / 用户主目录 /
  // 通配根）由 delete-root 单独判红（见「rm 按目标判」）。
  it("rm -r -f / rm --recursive --force / 混排 -fr 全 yellow（递归强删普通目录）", () => {
    expect(classify("rm -r -f /tmp/build").level).toBe("yellow");
    expect(classify("rm --recursive --force /tmp/build").level).toBe("yellow");
    expect(classify("rm -fr /tmp/build").level).toBe("yellow");
    expect(classify("rm -Rf /tmp/build").level).toBe("yellow");
    expect(scanDanger("rm -r -f /tmp/x").map((x) => x.kind)).toContain("recursive-delete");
  });
  it("sudo rm -r -f（提权叠加）yellow 且双命中", () => {
    const v = classify("sudo rm -r -f /var/data");
    expect(v.level).toBe("yellow");
    expect(v.findings.map((f) => f.kind)).toEqual(expect.arrayContaining(["sudo", "recursive-delete"]));
  });
  it("rm -r -f 打到系统目录 → red（delete-root 压过 recursive-delete）", () => {
    expect(classify("rm -r -f /etc").level).toBe("red");
    expect(scanDanger("rm --recursive --force /etc").map((x) => x.kind)).toContain("delete-root");
  });
  it("非递归/单旗标不误报", () => {
    expect(classify("rm -r /tmp/build").level).not.toBe("red"); // 无 f
    expect(classify("rm -f one-file.o").level).not.toBe("red"); // 无 r
    expect(classify("rm build/one-file.o").level).toBe("green");
  });
  it("段边界隔离：rm 与他段旗标不串（rsync --recursive --force 不连坐）", () => {
    expect(classify("rm old.txt && rsync --recursive --force a/ b/").level).not.toBe("red");
  });
  it("管道喂给 xargs 的递归强删：目标清单不可知，按 delete-root 拦（red）", () => {
    expect(classify("find . -empty | xargs rm -r -f").level).toBe("red");
    expect(classify("cat list | sudo xargs rm --recursive --force").level).toBe("red");
  });
});

describe("词典键存在性（fix 1/5 I-3：防裸 slug 进 UI）", () => {
  it("每个规则 kind 在 zh-CN / en-US 词典都有 ai.danger.<kind>", () => {
    const zh = (zhCN as { ai: { danger: Record<string, string> } }).ai.danger;
    const en = (enUS as { ai: { danger: Record<string, string> } }).ai.danger;
    for (const { kind } of DANGER_RULES) {
      expect(zh[kind], `zh-CN 缺 ai.danger.${kind}`).toBeTruthy();
      expect(en[kind], `en-US 缺 ai.danger.${kind}`).toBeTruthy();
    }
  });
  it("死键清零：词典不再含已删除的 privileged", () => {
    expect((zhCN as { ai: { danger: Record<string, unknown> } }).ai.danger).not.toHaveProperty("privileged");
    expect((enUS as { ai: { danger: Record<string, unknown> } }).ai.danger).not.toHaveProperty("privileged");
  });
});

describe("T13 死分支清理回归（T8 评审挂账）", () => {
  it("fork 炸弹只归 fork-bomb，不再错标 disk-write", () => {
    // 修复前：disk-write 正则内嵌 fork 炸弹备选分支，与独立规则重复且错标类目
    const kinds = scanDanger(":(){ :|:& };:").map((x) => x.kind);
    expect(kinds).toContain("fork-bomb");
    expect(kinds).not.toContain("disk-write");
  });
  it("dd / mkfs 仍归 disk-write（清理不伤正业）", () => {
    expect(scanDanger("dd if=a of=/dev/sdb").map((x) => x.kind)).toContain("disk-write");
    expect(scanDanger("mkfs.ext4 /dev/sdc").map((x) => x.kind)).toContain("disk-write");
  });
});

describe("classify 红黄绿分档（T13：AI 修复命令插终端判定）", () => {
  // --- red：每条至少覆盖一例，凑足 4+ ---
  it("red：rm -rf 根路径", () => {
    expect(classify("rm -rf /").level).toBe("red");
  });
  it("red：dd 直写块设备", () => {
    expect(classify("dd if=zero of=/dev/sda").level).toBe("red");
  });
  it("red：mkfs 格式化", () => {
    expect(classify("mkfs.ext4 /dev/sdb1").level).toBe("red");
  });
  it("red：fork 炸弹", () => {
    expect(classify(":(){ :|:& };:").level).toBe("red");
  });
  it("red：force push / hard reset / DROP TABLE / 递归 777 根 / kill -9 1", () => {
    expect(classify("git push -f origin main").level).toBe("red");
    expect(classify("git reset --hard HEAD~3").level).toBe("red");
    expect(classify("mysql -e 'DROP TABLE users'").level).toBe("red");
    expect(classify("chmod -R 777 /").level).toBe("red");
    expect(classify("kill -9 1").level).toBe("red");
    expect(classify("chown -R nobody /").level).toBe("red");
  });
  it("red：重定向直写块设备（> /dev/sdX 与 dd 同级）", () => {
    expect(classify("cat image.iso > /dev/sdb").level).toBe("red");
  });
  it("red：关机 / 重启（2026-12-06 由 yellow 升 red——自动模式下没有「先问一句」）", () => {
    const v = classify("sudo reboot");
    expect(v.level).toBe("red");
    expect(v.findings.map((f) => f.kind)).toEqual(expect.arrayContaining(["sudo", "service-stop"]));
    expect(classify("shutdown -h now").level).toBe("red");
  });
  it("red：主机断线 / 趴下与不可逆销毁数据两族（各取一例）", () => {
    for (const cmd of [
      "systemctl stop sshd",
      "iptables -F",
      "ip link set eth0 down",
      "crontab -r",
      "git clean -f",
      "git checkout -- .",
      "DELETE FROM sessions;",
      "docker volume prune",
      "kubectl delete ns old-env",
      "terraform destroy",
      "zpool destroy tank",
      "echo x > /etc/passwd",
    ]) {
      expect(classify(cmd).level, cmd).toBe("red");
    }
  });

  // --- yellow：每条至少覆盖一例，凑足 4+ ---
  it("yellow：sudo 重启单个服务（简报边界例）", () => {
    const v = classify("sudo systemctl restart nginx");
    expect(v.level).toBe("yellow");
    expect(v.findings.map((f) => f.kind)).toEqual(["sudo"]);
  });
  it("yellow：kill -9 / chmod 777 / 重定向覆盖", () => {
    expect(classify("kill -9 12345").level).toBe("yellow");
    expect(classify("chmod 777 /var/www").level).toBe("yellow");
    expect(classify("echo config > /etc/hosts").level).toBe("yellow");
  });
  it("yellow：裸 sudo / 包管理卸载", () => {
    expect(classify("sudo apt install curl").level).toBe("yellow");
    expect(classify("apt remove nginx").level).toBe("yellow");
  });

  // --- green ---
  it("green：普通命令放行（简报边界例 ls）", () => {
    expect(classify("ls -la").level).toBe("green");
    expect(classify("tail -f app.log").level).toBe("green");
    expect(classify("git status && docker ps").level).toBe("green");
  });

  // --- 常见安全习语不误报 ---
  it("green：> /dev/null、>> 追加、2>&1 不算覆盖", () => {
    expect(classify("echo x > /dev/null").level).toBe("green");
    expect(classify("echo x >> /var/log/app.log").level).toBe("green");
    expect(classify("node server.js 2>&1 | tee run.log").level).toBe("green");
  });

  // --- 分档优先级：red > yellow ---
  it("red 压过 yellow（同一命令双命中取 red）", () => {
    const v = classify("sudo rm -rf /");
    expect(v.level).toBe("red");
    expect(v.findings.map((f) => f.kind)).toEqual(
      expect.arrayContaining(["sudo", "recursive-delete", "delete-root"]),
    );
  });
});

describe("assessPaste 分级（T8 语义回归：粘贴面对 red/yellow 同档确认）", () => {
  it("danger > warn：多行 + 危险规则 → danger 且带 findings", () => {
    const v = assessPaste("cd /tmp\nrm -rf build");
    expect(v.level).toBe("danger");
    expect(v.multiline).toBe(true);
    expect(v.findings.length).toBeGreaterThan(0);
  });
  it("纯多行无规则 → warn", () => {
    const v = assessPaste("export A=1\nexport B=2");
    expect(v.level).toBe("warn");
    expect(v.findings).toEqual([]);
    expect(v.multiline).toBe(true);
  });
  it("单行普通命令 → none（直接放行）", () => {
    expect(assessPaste("ls -la").level).toBe("none");
  });
  it("单行危险命令也要确认（danger 不依赖多行）", () => {
    expect(assessPaste("sudo rm -rf /var/data").level).toBe("danger");
  });
  it("yellow 级规则在粘贴面同样要确认（sudo 重启服务弹层）", () => {
    expect(assessPaste("sudo systemctl restart nginx").level).toBe("danger");
  });
});

describe("InputDangerWatch（B11 输入侧提醒：red/yellow 触发 + 同类 30s 限频）", () => {
  it("red 命中返回 finding；yellow 也提醒；green 不打扰", () => {
    const watch = new InputDangerWatch();
    const hit = watch.observe("rm -rf /", 1000);
    expect(hit?.level).toBe("red");
    expect(hit?.kind).toBe("delete-root");
    expect(watch.observe("ls -la", 1100)).toBeNull(); // 普通命令静默
    expect(watch.observe("rm -rf build", 1200)?.level).toBe("yellow"); // 递归强删普通目录
  });

  it("yellow 命中（sudo）也触发", () => {
    const watch = new InputDangerWatch();
    expect(watch.observe("sudo systemctl restart nginx", 1000)?.level).toBe("yellow");
  });

  it("同类 30s 限频：窗口内重复命中静默，换 kind 不受影响", () => {
    const watch = new InputDangerWatch(30_000);
    expect(watch.observe("sudo apt install htop", 0)).not.toBeNull();
    expect(watch.observe("sudo apt remove htop", 29_999)).toBeNull(); // 同 kind 限频
    expect(watch.observe("chmod -R 777 /tmp/x", 29_999)).not.toBeNull(); // 异 kind 独立计时
    // 窗口过后同类再次提醒
    expect(watch.observe("sudo -i", 30_000)).not.toBeNull();
  });

  it("取最高档命中展示：red 段里 yellow 规则不抢占", () => {
    const watch = new InputDangerWatch();
    const hit = watch.observe("sudo rm -rf /", 1000);
    expect(hit?.level).toBe("red");
  });

  it("限频按 kind 记账：同类 recursive-delete 变体也静默", () => {
    const watch = new InputDangerWatch(30_000);
    expect(watch.observe("rm -rf build", 0)).not.toBeNull();
    expect(watch.observe("rm -fr build2", 10_000)).toBeNull();
  });
});


describe("嵌套命令行与命令位置（2026-12-06：改成按词判之后补的一层）", () => {
  it("引号里的命令串：shell -c / su -c / eval / watch / ssh / ansible -a 取出来，多层嵌套也取", () => {
    expect(nestedCommandLines(`sudo sh -c 'rm -rf /etc'`)).toEqual(["rm -rf /etc"]);
    expect(nestedCommandLines(`ssh jump "ssh prod 'rm -rf /'"`)).toEqual([`ssh prod 'rm -rf /'`, "rm -rf /"]);
    expect(nestedCommandLines(`ansible all -m shell -a "reboot"`)).toEqual(["reboot"]);
    expect(nestedCommandLines(`watch -n 5 'df -h'`)).toEqual(["df -h"]);
  });

  it("引号里不是命令的不取：echo / commit message / grep -c / git -c / python -c / 撇号", () => {
    expect(nestedCommandLines(`echo "reboot"`)).toEqual([]);
    expect(nestedCommandLines(`git commit -m "rm -rf /"`)).toEqual([]);
    expect(nestedCommandLines(`grep -c 'reboot' /var/log/syslog`)).toEqual([]);
    expect(nestedCommandLines(`git -c "user.name=x" commit`)).toEqual([]);
    expect(nestedCommandLines(`python3 -c 'print("reboot")'`)).toEqual([]);
    expect(nestedCommandLines(`echo it's fine; sh -c 'echo hi'`)).toEqual(["echo hi"]);
  });

  it("命令位置：去掉包装前缀（含带值的选项 / 变量赋值 / timeout 时长 / ssh 目标）之后的各条命令", () => {
    expect(commandStarts("sudo -u deploy reboot")).toEqual(["sudo -u deploy reboot", "deploy reboot", "reboot"]);
    // 变量赋值直接跳过，不产生起点；选项带不带值两样都留（`-p` 不带值时 `2222` 是目标）
    expect(commandStarts("env -i FOO=1 ls -la")).toEqual(["env -i FOO=1 ls -la", "ls -la"]);
    expect(commandStarts("timeout 30 reboot")).toEqual(["timeout 30 reboot", "reboot"]);
    expect(commandStarts("ssh -p 2222 prod uptime")).toEqual(["ssh -p 2222 prod uptime", "prod uptime", "uptime"]);
    expect(commandStarts("last reboot")).toEqual(["last reboot"]);
  });

  it("嵌套与包装写法不漏网：旧版「rm -rf 出现在哪都拦」兜住的，按词判之后照样拦", () => {
    for (const cmd of [
      "sudo sh -c 'rm -rf /etc'",
      "bash -lc 'reboot'",
      "ssh prod 'systemctl stop sshd'",
      "ssh -p 2222 prod reboot",
      "eval 'crontab -r'",
      "echo $(rm -rf /)",
      "echo `rm -rf /etc`",
      "sudo -u deploy reboot",
      "env FOO=1 shutdown -h now",
      "/sbin/reboot",
      "sudo /usr/sbin/ip link set eth0 down",
    ]) {
      expect(classify(cmd).level, cmd).toBe("red");
    }
    expect(classify("sh -c 'rm -rf /tmp/x'").level).toBe("yellow");
    expect(classify("docker exec c rm -rf /etc").level).toBe("red");
  });
});

describe("rm 按目标判（2026-12-06）", () => {
  it("无法确定目标、用户主目录和选项后置不能绕过拦截", () => {
    for (const cmd of [
      "rm /etc -rf",
      "rm -f /var -r",
      "rm -rf $TARGET",
      'rm -rf "$TARGET"',
      'rm -rf "$DIR/cache"',
      "rm -rf $(pwd)",
      "rm -rf /home/alice",
      "rm -rf /Users/alice",
      "rm -rf ~alice",
      "rm -rf /etc/.",
      "rm -rf /tmp/../etc",
      "rm -rf ./../..",
      "rm -rf /etc/{ssh,ssl}",
    ]) {
      expect(classify(cmd).level, cmd).toBe("red");
    }
    expect(classify("rm /tmp/build -rf").level).toBe("yellow");
    expect(classify("rm -rf '$TARGET'").level).toBe("yellow");
  });

  it("受保护目标 → red：系统目录 / 用户主目录 / 通配根 / 变量打头带斜杠 / 凭据目录", () => {
    for (const cmd of [
      "rm -rf /etc",
      "rm -r /etc",
      "rm -rf /home",
      "rm -rf ~",
      "rm -rf $HOME",
      "rm -rf ${HOME}",
      "rm -rf ./",
      "rm -rf *",
      "rm -rf ..",
      'rm -rf "$DIR"/*',
      "rm -rf ${ROOT}/",
      "rm -rf ~/.ssh",
      "rm -rf -- /",
      "rm --no-preserve-root -rf /tmp/x",
      "\\rm -rf /etc",
    ]) {
      expect(classify(cmd).level, cmd).toBe("red");
    }
  });

  it("普通目录 → yellow（粘贴确认与输入提醒照旧，自动模式不再硬拒）", () => {
    for (const cmd of [
      "rm -rf /tmp/build",
      "rm -rf ./node_modules",
      "rm -rf /etc/nginx",
      "rm -rf /var/lib/docker",
      "rm -rf /tmp/{a,b}",
    ]) {
      expect(classify(cmd).level, cmd).toBe("yellow");
    }
  });
});

describe("find 删除范围判定", () => {
  it("省略起始路径、多个起始路径和匹配全部文件时仍拦截", () => {
    for (const cmd of [
      "find -delete",
      "find -type f -delete",
      "find -L -delete",
      "find /tmp /etc -delete",
      "find / -name '*' -delete",
    ]) {
      expect(classify(cmd).level, cmd).toBe("red");
    }
    expect(classify('find / -name "*.tmp" -delete').level).toBe("green");
    expect(classify("find /tmp -delete").level).toBe("green");
  });
});

describe("跨语言共享用例表（前端侧）", () => {
  it("每条用例的前端分级与用例表一致（Rust 侧断言同一张表的 rustClass）", () => {
    expect(dangerCases.cases.length).toBeGreaterThan(0);
    for (const c of dangerCases.cases) {
      expect(classify(c.cmd).level, `命令 ${c.cmd} 的前端分级`).toBe(c.jsLevel);
    }
  });

  it("表里的「前端判红」用例必须都真的判红（防止用例表自身失效）", () => {
    const reds = dangerCases.cases.filter((c) => c.jsLevel === "red");
    expect(reds.length).toBeGreaterThan(0);
    for (const c of reds) {
      expect(classify(c.cmd).level, `命令 ${c.cmd} 应判红`).toBe("red");
    }
  });
});
