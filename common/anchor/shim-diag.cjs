// [anchor:岸(An)]
'use strict';
// 垫片自诊断：wrapper.node 加载失败时，自己算出缺哪几个导出符号。
//
// 背景：Windows 上 wrapper.node 从 QQNT.dll 导入一堆 Node/V8 符号（napi_*、node::*、v8::*）。
// QQ 原装的 QQNT.dll 自带一套 Node 运行时，跟我们的 node.exe 一起加载会撞车，
// 所以包里那个是我们自己造的「转发垫片」。垫片里硬编码了导出名单，
// QQ 换一个 build 就可能多要一两个 —— 少一个就 ERR_DLOPEN_FAILED。
//
// 这个模块做的事：读 wrapper.node 的导入表，读 QQNT.dll 的导出表，差集一减。
// 纯 Node，不需要 VS / dumpbin，也不需要用户跑任何脚本。
//
// 只在 Windows 上有意义（Linux 用 LD_PRELOAD 的 qqshim.so，不是这个路子）。

const fs = require('node:fs');

/** 解析 PE 结构，返回一个能 rva→偏移 的上下文 */
function parsePe(buf) {
  if (buf.toString('latin1', 0, 2) !== 'MZ') return null;
  const peOff = buf.readUInt32LE(0x3c);
  if (buf.toString('latin1', peOff, peOff + 4) !== 'PE\0\0') return null;
  const coff = peOff + 4;
  const numSections = buf.readUInt16LE(coff + 2);
  const sizeOptHdr = buf.readUInt16LE(coff + 16);
  const opt = coff + 20;
  const magic = buf.readUInt16LE(opt);
  const is64 = magic === 0x20b;
  const ddOff = opt + (is64 ? 112 : 96);
  const secOff = opt + sizeOptHdr;
  const sections = [];
  for (let i = 0; i < numSections; i++) {
    const s = secOff + i * 40;
    sections.push({
      vsize: buf.readUInt32LE(s + 8),
      vaddr: buf.readUInt32LE(s + 12),
      rawsize: buf.readUInt32LE(s + 16),
      rawptr: buf.readUInt32LE(s + 20),
    });
  }
  const rva2off = (rva) => {
    for (const s of sections) {
      if (rva >= s.vaddr && rva < s.vaddr + Math.max(s.vsize, s.rawsize)) {
        return s.rawptr + (rva - s.vaddr);
      }
    }
    return -1;
  };
  return { buf, is64, ddOff, rva2off };
}

const readCStr = (pe, rva) => {
  const o = pe.rva2off(rva);
  if (o < 0) return '';
  let e = o;
  while (e < pe.buf.length && pe.buf[e] !== 0) e++;
  return pe.buf.toString('latin1', o, e);
};

/** 读出这个 PE 自己导出了哪些函数名 */
function readExports(pe) {
  const buf = pe.buf;
  const expRva = buf.readUInt32LE(pe.ddOff); // 目录项 0 = Export Table
  if (!expRva) return [];
  const eo = pe.rva2off(expRva);
  if (eo < 0) return [];
  const nNames = buf.readUInt32LE(eo + 24);
  const namesRva = buf.readUInt32LE(eo + 32);
  const names = [];
  const no = pe.rva2off(namesRva);
  if (no < 0) return [];
  for (let i = 0; i < nNames && i < 20000; i++) {
    const nr = buf.readUInt32LE(no + 4 * i);
    const s = readCStr(pe, nr);
    if (s) names.push(s);
  }
  return names;
}

/** 读出这个 PE 从别的 DLL 导入了哪些函数：{ 'kernel32.dll': [...], ... } */
function readImports(pe) {
  const buf = pe.buf;
  const importRva = buf.readUInt32LE(pe.ddOff + 8); // 目录项 1 = Import Table
  const out = {};
  if (!importRva) return out;
  const thunkSize = pe.is64 ? 8 : 4;
  const ordinalFlag = pe.is64 ? (1n << 63n) : (1n << 31n);
  let desc = pe.rva2off(importRva);
  while (desc > 0 && desc + 20 <= buf.length) {
    const nameRva = buf.readUInt32LE(desc + 12);
    const ftRva = buf.readUInt32LE(desc + 16);
    if (!nameRva && !ftRva) break;
    const dll = readCStr(pe, nameRva);
    const funcs = [];
    let t = ftRva ? pe.rva2off(ftRva) : -1;
    while (t > 0 && t + thunkSize <= buf.length) {
      const val = pe.is64 ? buf.readBigUInt64LE(t) : BigInt(buf.readUInt32LE(t));
      if (val === 0n) break;
      if ((val & ordinalFlag) !== 0n) {
        funcs.push('#ord' + (val & 0xffffn).toString());
      } else {
        const hn = pe.rva2off(Number(val & 0x7fffffffn));
        if (hn > 0) {
          // 前 2 字节是 hint，名字从 hn+2 开始
          let e = hn + 2;
          while (e < buf.length && buf[e] !== 0) e++;
          funcs.push(buf.toString('latin1', hn + 2, e));
        }
      }
      t += thunkSize;
      if (funcs.length > 4000) break;
    }
    if (dll) out[dll.toLowerCase()] = funcs.filter(Boolean);
    desc += 20;
  }
  return out;
}

/**
 * 对比 wrapper.node 要的 和 垫片给的。
 * @param {string} wrapperPath  wrapper.node 的绝对路径
 * @param {string} shimPath     QQNT.dll（垫片）的绝对路径
 * @returns {null | {missing: string[], wrapperNeeds: number, shimExports: number, shimDllDeps: string[]}}
 */
function diagnoseShim(wrapperPath, shimPath) {
  let wrapperBuf;
  let shimBuf;
  try {
    wrapperBuf = fs.readFileSync(wrapperPath);
    shimBuf = fs.readFileSync(shimPath);
  } catch (_) {
    return null;
  }
  const wrapper = parsePe(wrapperBuf);
  const shim = parsePe(shimBuf);
  if (!wrapper || !shim) return null;

  const imports = readImports(wrapper);
  const needed = imports['qqnt.dll'];
  if (!needed) {
    // 它压根不依赖 QQNT.dll —— 那问题不在垫片
    return null;
  }
  const have = new Set(readExports(shim));
  const missing = needed.filter((n) => !have.has(n));
  const deps = Object.keys(imports);
  const shimImports = Object.keys(readImports(shim));
  return {
    missing,
    wrapperNeeds: needed.length,
    shimExports: have.size,
    shimDllDeps: shimImports,
    wrapperDllDeps: deps,
  };
}

/** 打印成一段人话 */
function reportShimDiag(info, paths, log) {
  const out = typeof log === 'function' ? log : (s) => console.error(s);
  if (!info) return;
  const { missing, wrapperNeeds, shimExports, shimDllDeps } = info;
  out('');
  out('[垫片诊断] wrapper.node 要 ' + wrapperNeeds + ' 个符号，垫片给了 ' + shimExports + ' 个');
  if (!missing.length) {
    out('[垫片诊断] 符号齐了 —— 那这次加载失败跟垫片无关，往别处查（见 docs/给AI-垫片不匹配怎么查.md）');
    return;
  }
  out('[垫片诊断] 缺 ' + missing.length + ' 个：');
  for (const n of missing) out('    ' + n);
  out('');
  out('[垫片诊断] 怎么补：');
  out('  1) 把上面的名字加进垫片的 .def 导出名单');
  out('  2) 重编 QQNT.dll（这几个符号的机器码直接照抄垫片里已有的那几条 jmp 桩）');
  out('  3) 只认下面这几个是系统自带的依赖才正常：KERNEL32.dll、msvcrt.dll');
  out('     现在垫片依赖：' + (shimDllDeps.join(', ') || '（读不出来）'));
  out('  4) 补之前先看 docs/给AI-垫片不匹配怎么查.md，里面有完整流程');
  out('');
}

module.exports = { diagnoseShim, reportShimDiag, parsePe, readExports, readImports };
// fp:234aef55d5 · shore-under-moon
