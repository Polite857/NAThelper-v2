import { describe, expect, it } from 'vitest';
import { Blacklist, formatRange, parseBlacklistRule } from '../../src/core/blacklist';

describe('IPv4 黑名单规则解析', () => {
  it.each([
    ['113.75.1.10', 0x714b010a, 0x714b010a, '113.75.1.10'],
    ['113.75.*.*', 0x714b0000, 0x714bffff, '113.75.0.0/16'],
    ['113.75', 0x714b0000, 0x714bffff, '113.75.0.0/16'],
    ['113.75.1.0/24', 0x714b0100, 0x714b01ff, '113.75.1.0/24'],
    ['113.75.1.10-113.75.1.200', 0x714b010a, 0x714b01c8, '113.75.1.10 - 113.75.1.200'],
    ['１１３．７５．＊．＊', 0x714b0000, 0x714bffff, '113.75.0.0/16'],
    ['0.0.0.0/0', 0, 0xffffffff, '全部 IPv4 地址'],
  ])('解析 %s', (text, lo, hi, range) => {
    const parsed = parseBlacklistRule(text); expect(parsed.ok).toBe(true);
    if (parsed.ok) { expect(parsed.value.lo).toBe(lo); expect(parsed.value.hi).toBe(hi); expect(parsed.value.range).toBe(range); }
  });
  it('拒绝 IPv6、非法段、倒序范围和越界前缀', () => {
    for (const bad of ['', '::1', '1.2.3.4/33', '1.2.999.4', '1.*.3.4', '10-1.0.0.1', '1.2.3.4/24-1.2.3.5', 'abc']) expect(parseBlacklistRule(bad).ok).toBe(false);
  });
  it('把范围归一化为 CIDR 或起止区间', () => {
    expect(formatRange(0x0a000000, 0x0affffff)).toBe('10.0.0.0/8');
    expect(formatRange(0x0a000001, 0x0a000002)).toBe('10.0.0.1 - 10.0.0.2');
  });
});

describe('黑名单匹配与作用域', () => {
  it('手工规则全局生效、累加命中、按范围去重并支持删除/清空', () => {
    const blacklist = new Blacklist(); const added = blacklist.addManual('113.75.*.*'); expect(added.ok).toBe(true);
    expect(blacklist.match('113.75.8.9', 3)?.range).toBe('113.75.0.0/16');
    expect(blacklist.match('113.76.8.9', 3)).toBeNull(); expect(blacklist.snapshot()[0].hits).toBe(1);
    expect(blacklist.addManual('113.75').ok).toBe(false);
    const id = blacklist.snapshot()[0].id; expect(blacklist.delete(id)).toBe(true); expect(blacklist.size()).toBe(0);
    blacklist.addManual('10.0.0.1'); expect(blacklist.clear()).toBe(1); expect(blacklist.size()).toBe(0);
  });
  it('BT 自动规则仅作用于指定映射，不误伤其他映射', () => {
    const blacklist = new Blacklist(); expect(blacklist.addAuto('127.0.0.1', 2, 'BT反吸血程序封禁（映射#2）')).not.toBeNull();
    expect(blacklist.match('127.0.0.1', 1)).toBeNull(); expect(blacklist.match('127.0.0.1', 2)?.mapId).toBe(2);
    expect(blacklist.addAuto('127.0.0.1', 2, '')).toBeNull(); expect(blacklist.snapshot()[0].hits).toBe(1);
    expect(blacklist.covers('127.0.0.2', 2)).toBe(false); expect(blacklist.covers('127.0.0.1', 3)).toBe(false);
  });
});
