import dayjs from 'dayjs';
import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '@/db/schema';
import { ensureSeed } from '@/db/seed';
import { markRemote } from '@/db/tracking';
import type { Transaction } from '@/domain/types';
import { clearMonthTransactions, previewMonthClear, wipeLocal } from '@/services/backup';
import { listCategories } from '@/services/categories';
import { collectChanges } from '@/sync/sync';

/** v1.6 按月清除流水（详细设计-按月清除流水 §3） */

const at = (s: string) => dayjs(s).valueOf();
let seq = 0;
/** 以「已从云端同步」的方式写入（不标记待同步），这样才能检验清除后哪些记录变成待同步 */
async function put(p: Partial<Transaction> & Pick<Transaction, 'occurredAt'>): Promise<string> {
  const id = p.id ?? `t${++seq}`;
  await db.transaction('rw', db.transactions, async (tx) => {
    markRemote(tx);
    await db.transactions.add({
      id, type: 'expense', amount: 1000, accountId: 'default', categoryId: 'exp-food', createdAt: 1, updatedAt: 1, ...p,
    });
  });
  return id;
}
const alive = async () => (await db.transactions.filter((t) => !t.deleted).toArray()).map((t) => t.id).sort();

beforeEach(async () => {
  await wipeLocal();
  await ensureSeed();
  // 10 月：手动 2 笔（含 1 笔收入）、微信 1 笔、支付宝 1 笔；边界记录；9 月、11 月各 1 笔；已删除 1 笔
  await put({ id: 'oct-manual', occurredAt: at('2026-10-15 12:00'), amount: 2300 });
  await put({ id: 'oct-income', occurredAt: at('2026-10-10 09:00'), type: 'income', categoryId: 'inc-salary', amount: 800000 });
  await put({ id: 'oct-wechat', occurredAt: at('2026-10-20 08:00'), amount: 1999, source: 'wechat' });
  await put({ id: 'oct-alipay', occurredAt: at('2026-10-21 08:00'), amount: 410, source: 'alipay' });
  await put({ id: 'oct-first', occurredAt: at('2026-10-01 00:00:00'), amount: 100 });
  await put({ id: 'oct-last', occurredAt: dayjs('2026-10-31').endOf('day').valueOf(), amount: 200 });
  await put({ id: 'sep-last', occurredAt: dayjs('2026-09-30').endOf('day').valueOf() });
  await put({ id: 'nov-first', occurredAt: at('2026-11-01 00:00:00') });
  await put({ id: 'oct-deleted', occurredAt: at('2026-10-05 10:00'), amount: 99999, deleted: true });
});

describe('预览（M06，【补充 E2】）', () => {
  it('全部来源：笔数与收支合计，不含已删除', async () => {
    expect(await previewMonthClear('2026-10', 'all')).toEqual({ count: 6, expense: 2300 + 1999 + 410 + 100 + 200, income: 800000 });
  });

  it('按来源', async () => {
    expect(await previewMonthClear('2026-10', 'wechat')).toEqual({ count: 1, expense: 1999, income: 0 });
    expect(await previewMonthClear('2026-10', 'manual')).toEqual({ count: 4, expense: 2600, income: 800000 });
    expect(await previewMonthClear('2026-12', 'all')).toEqual({ count: 0, expense: 0, income: 0 });
  });
});

describe('清除（R1）', () => {
  it('只清除该月，含月初月末边界；相邻月份与分类不受影响（M01 / M02）', async () => {
    const before = (await listCategories()).length;
    expect(await clearMonthTransactions('2026-10')).toBe(6);
    expect(await alive()).toEqual(['nov-first', 'sep-last']);
    expect((await listCategories()).length).toBe(before);
  });

  it('标记删除并待同步（M03）', async () => {
    const t0 = Date.now();
    await clearMonthTransactions('2026-10');
    const rec = await db.transactions.get('oct-wechat');
    expect(rec).toMatchObject({ deleted: true, dirty: 1 });
    expect(rec!.updatedAt).toBeGreaterThanOrEqual(t0);
    const pushed = (await collectChanges()).filter((c) => c.entity === 'transactions').map((c) => c.id).sort();
    expect(pushed).toEqual(['oct-alipay', 'oct-first', 'oct-income', 'oct-last', 'oct-manual', 'oct-wechat']);
  });

  it('只清除微信导入（M04，【补充 E1】）', async () => {
    expect(await clearMonthTransactions('2026-10', 'wechat')).toBe(1);
    expect(await alive()).not.toContain('oct-wechat');
    expect(await alive()).toContain('oct-alipay');
    expect(await alive()).toContain('oct-manual');
  });

  it('只清除手动记录（M05，【补充 E1】）', async () => {
    expect(await clearMonthTransactions('2026-10', 'manual')).toBe(4);
    expect(await alive()).toEqual(['nov-first', 'oct-alipay', 'oct-wechat', 'sep-last']);
  });

  it('再次清除同一月返回 0', async () => {
    await clearMonthTransactions('2026-10');
    expect(await clearMonthTransactions('2026-10')).toBe(0);
  });

  it('月份格式错误时抛错且不修改数据（M10）', async () => {
    const before = await alive();
    for (const bad of ['2026-1', '202610', '2026-13', '']) {
      await expect(clearMonthTransactions(bad)).rejects.toThrow('月份格式');
      await expect(previewMonthClear(bad, 'all')).rejects.toThrow('月份格式');
    }
    expect(await alive()).toEqual(before);
  });
});
