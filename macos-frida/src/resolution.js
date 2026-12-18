// ModResolution — 屏幕内分辨率解锁 (1512x982 / 1512x850)
// 原理 (2026-12-17 反汇编 + 运行时实证):
//   游戏自己的选项界面 WitchTrials.Views.OptionsUi 只用
//   CameraManagerExtended.AvailableResolutionsForPc 填充分辨率下拉框:
//       Configuration.ResolutionsForPc.Where(r => IsWithinResolutionRange(r)).ToArray()
//   · ResolutionsForPc 是配置资产 (resources.assets) 里的固定 7 项, 降序:
//       2560x1440, 2240x1260, 1920x1080, 1600x900, 1440x810, 1366x768, 1280x720
//   · IsWithinResolutionRange(size) 用 Screen.resolutions 最后一项宽高做上限:
//       width >= size.x && height >= size.y
//     macOS 上 Screen.resolutions 只有一项 (当前缩放后的逻辑分辨率, 本机 1512x982),
//     于是 1600x900 因 1600 > 1512 被过滤 → 下拉框最大只剩 1440x810。
//   · 下拉框索引与 ResolutionLevel 的映射: 索引 = ResolutionLevel - 不可用选项数
//     (OptionsUi._unavailableResolutionOptionCount), 依赖"可用项是配置数组的连续后缀"。
// 改法 (两段, 2026-12-17):
//   ① 解锁固定列表里的高档位: hook get_AvailableResolutionsForPc, onLeave 把返回值/缓存
//      直接换成 Configuration.ResolutionsForPc 全量数组 —— 绕开 IsWithinResolutionRange
//      的"不超过 Screen.resolutions(1512x982)"限制, 不改系统显示设置也能选 2560x1440 等
//      (与系统显示分辨率调大后 Screen.resolutions 变大时的行为一致)。
//      OptionsUi 的不可用选项数 = ResolutionsForPc.Length - AvailableResolutionsForPc.Length
//      (Initialize state machine 实证) → 全量返回后不可用数 = 0, 下拉索引 == ResolutionLevel。
//   ② 补两个屏幕内选项: 原地把配置数组两个槽位替换 (数组长度/下标不变):
//       index 2: 1920x1080 → 1512x982 (屏幕逻辑分辨率, 全屏/顶满)
//       index 3: 1600x900  → 1512x850 (宽度顶满的 16:9, 窗口/无裁切)
//   替换后数组仍是降序 [2560x1440, 2240x1260, 1512x982, 1512x850, 1440x810, 1366x768, 1280x720],
//   旧存档里的 ResolutionLevel (1440x810=4) 保持含义不变。
// 时机: hook CameraManagerExtended.InitializeService (引擎启动初始化服务, 早于选项 UI) 做 ②;
//   get_AvailableResolutionsForPc 的 onEnter/onLeave 兜底 (先补丁/清缓存, 再强制返回全量)。
// 字段偏移 (macOS 版实证, 与 Windows dump.cs 有差异):
//   CameraManagerExtended: Configuration @0xF8, _availableResolutionsForPc @0xF0
//   CameraConfigurationExtended: ResolutionsForPc @0x18
//   Vector2Int[]: 长度 @0x18, 元素 (x,y 各 int32) 自 @0x20 起, 步长 8
'use strict';

import { A, dbg, findClassAcrossImages, swallowed, swallowedWarn } from "./utils.js";
import { info } from "./log.js";

var hooked = false;
var hookedAddrs = {};
var patchedOnce = false;
var fullOnce = false;
var OFF = { config: 0xF8, cache: 0xF0, resolutions: 0x18, arrLen: 0x18, arrData: 0x20 };

// 原地替换: 只动仍然匹配原值的槽位 (幂等; 重复调用无副作用)
function patchConfig(self, tag) {
    try {
        if (!self || self.isNull() || self.toInt32() < 0x10000) return false;
        var cfg = self.add(OFF.config).readPointer();
        if (cfg.isNull() || cfg.toInt32() < 0x10000) return false;
        var arr = cfg.add(OFF.resolutions).readPointer();
        if (arr.isNull() || arr.toInt32() < 0x10000) return false;
        var n = arr.add(OFF.arrLen).readS32();
        if (n < 4 || n > 64) return false;   // 布局不符时别乱写
        var changes = [];
        for (var i = 0; i < n; i++) {
            var x = arr.add(OFF.arrData + i * 8).readS32();
            var y = arr.add(OFF.arrData + i * 8 + 4).readS32();
            var nx = 0, ny = 0;
            if (x === 1920 && y === 1080) { nx = 1512; ny = 982; }
            else if (x === 1600 && y === 900) { nx = 1512; ny = 850; }
            if (!nx) continue;
            arr.add(OFF.arrData + i * 8).writeS32(nx);
            arr.add(OFF.arrData + i * 8 + 4).writeS32(ny);
            changes.push("[" + i + "] " + x + "x" + y + "→" + nx + "x" + ny);
        }
        if (changes.length) {
            // 清 AvailableResolutionsForPc 缓存, 让原逻辑按新数组重算
            self.add(OFF.cache).writePointer(ptr(0));
            if (!patchedOnce) {
                patchedOnce = true;
                info("[分辨率] 已解锁屏幕内分辨率 (" + tag + "): " + changes.join(", "));
            } else {
                dbg("[v3] resolution: 重打补丁 (" + tag + "): " + changes.join(", "));
            }
        }
        return changes.length > 0;
    } catch (e) {
        swallowedWarn("resolution.js:patchConfig", e);
        return false;
    }
}

function attachAt(addr, handlers, label) {
    var key = addr.toString();
    if (hookedAddrs[key]) return false;
    hookedAddrs[key] = true;
    Interceptor.attach(addr, handlers);
    dbg("[v3] resolution: hooked " + label + " @ " + addr);
    return true;
}

// 同时挂 methodPointer 和 virtualMethodPointer (接口/虚调用走 vtable 时用后者; 同址只挂一次)
function hookMethod(cls, name, argc, handlers, label) {
    var mi = A.cgm(cls, Memory.allocUtf8String(name), argc);
    if (!mi || mi.isNull()) return 0;
    var mp = mi.readPointer();
    var n = 0;
    if (mp && !mp.isNull()) n += attachAt(mp, handlers, label) ? 1 : 0;
    try {
        var vp = mi.add(8).readPointer();
        if (vp && !vp.isNull() && vp.toString() !== mp.toString())
            n += attachAt(vp, handlers, label + "(virtual)") ? 1 : 0;
    } catch (e) { swallowed("resolution.js:hookMethod", e); }
    return n;
}

export function setupResolutionHooks() {
    try {
        if (hooked) return;
        hooked = true;
        var cls = findClassAcrossImages("GigaCreation.NaninovelExtender.Cameras", "CameraManagerExtended");
        if (!cls || cls.isNull()) {
            dbg("[v3] resolution: CameraManagerExtended 未找到, 跳过分辨率解锁");
            return;
        }
        var count = 0;
        // 主入口: 引擎初始化服务 (此时 Configuration 实例已就绪, 早于选项 UI 读取)
        count += hookMethod(cls, "InitializeService", 0, {
            onEnter: function (a) {
                try { patchConfig(a[0], "InitializeService"); }
                catch (e) { swallowed("resolution.js:InitializeService.onEnter", e); }
            }
        }, "CameraManagerExtended.InitializeService");
        // 兜底 + 解锁 2560x1440 等高档位: 选项 UI / Initialize 查询可用分辨率时:
        //   onEnter 先把配置数组补丁打上;
        //   onLeave 强制返回/缓存 = 配置里全量 ResolutionsForPc (绕开屏幕上限过滤)。
        count += hookMethod(cls, "get_AvailableResolutionsForPc", 0, {
            onEnter: function (a) {
                this.self = a[0];
                try { patchConfig(a[0], "get_AvailableResolutionsForPc"); }
                catch (e) { swallowed("resolution.js:getAvailable.onEnter", e); }
            },
            onLeave: function (retval) {
                try {
                    var self = this.self;
                    if (!self || self.isNull()) return;
                    var cfg = self.add(OFF.config).readPointer();
                    if (cfg.isNull() || cfg.toInt32() < 0x10000) return;
                    var full = cfg.add(OFF.resolutions).readPointer();
                    if (full.isNull() || full.toInt32() < 0x10000) return;
                    // 缓存也换成全量数组: 否则下次调用会命中原版缓存的过滤后数组
                    self.add(OFF.cache).writePointer(full);
                    retval.replace(full);
                    if (!fullOnce) {
                        fullOnce = true;
                        var n = full.add(0x18).readS32();
                        var names = [];
                        for (var i = 0; i < n && i < 16; i++)
                            names.push(full.add(0x20 + i * 8).readS32() + "x" + full.add(0x24 + i * 8).readS32());
                        info("[分辨率] 已解锁全量可选列表 (" + n + " 项, 不检查屏幕上限): " + names.join(", "));
                    }
                } catch (e) { swallowedWarn("resolution.js:getAvailable.onLeave", e); }
            }
        }, "CameraManagerExtended.get_AvailableResolutionsForPc");
        if (!count) dbg("[v3] resolution: CameraManagerExtended 相关方法均未找到, 跳过分辨率解锁");
    } catch (e) { swallowedWarn("resolution.js:setupResolutionHooks", e); }
}
