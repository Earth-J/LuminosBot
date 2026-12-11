export class UserError extends Error {}

export function parseAmount(value) {
  const input = String(value).trim();
  if (!/^(?:0|[1-9]\d{0,6})(?:\.\d{1,2})?$/.test(input)) {
    throw new UserError('กรอกยอดเป็นตัวเลข เช่น 150 หรือ 150.50 (ไม่ใส่เครื่องหมายคั่นหลัก) / Enter an amount such as 150 or 150.50 without separators.');
  }
  const [baht, fraction = ''] = input.split('.');
  const satang = Number(baht) * 100 + Number(fraction.padEnd(2, '0'));
  if (satang <= 0 || satang > 999_999_900) throw new UserError('ยอดเงินต้องมากกว่า 0 และไม่เกิน 9,999,999 บาท / Amount must be greater than 0 and at most 9,999,999 THB.');
  return satang;
}

export function parseQuantity(value) {
  if (!/^[1-9]\d{0,3}$/.test(String(value).trim())) throw new UserError('จำนวนต้องเป็นจำนวนเต็ม 1–9999 / Quantity must be a whole number from 1 to 9999.');
  return Number(String(value).trim());
}

export function channelName(user, status = 'order') {
  const name = user.username.normalize('NFKC').toLowerCase()
    .replace(/[^\p{L}\p{M}\p{N}_-]/gu, '-').replace(/-+/g, '-').replace(/^-|-$/g, '').slice(0, 65);
  return `${status}-${name || user.id}`;
}

export function catalogTotal(product, quantity, catalog) {
  if (!Object.hasOwn(catalog, product)) return null;
  const total = parseAmount(catalog[product]) * quantity;
  if (!Number.isSafeInteger(total) || total > 999_999_900) throw new UserError('ยอดรวมเกินวงเงินที่รองรับ กรุณาติดต่อแอดมิน / This order exceeds the supported total. Contact shop staff.');
  return total;
}

// Locks cover the entire asynchronous transaction, including network calls.
export class KeyedLock {
  #busy = new Set();
  async run(key, fn) {
    if (this.#busy.has(key)) throw new UserError('รายการนี้กำลังดำเนินการอยู่ กรุณารอสักครู่ / This action is already in progress. Please wait.');
    this.#busy.add(key);
    try { return await fn(); } finally { this.#busy.delete(key); }
  }
}
