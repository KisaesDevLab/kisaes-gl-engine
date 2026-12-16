// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.
//
// The built-in bank line name cleaner (feed-fields-v1): a table of realistic,
// synthetic US bank strings, idempotence, the "never down to one word" rule,
// and the on / off switch. No database.

import { describe, it, expect, afterEach } from 'vitest';
import { builtInCleanerOn, cleanBankLineName as clean } from './bank-cleaner.js';
import { cleanBankDescription } from '../utils/bank-name-cleaner.js';

const TABLE: Array<[string, string | null]> = [
  // Electronic withdrawals and deposits, ACH fields
  ['ELECTRONIC WITHDRAWAL GUSTO PAYROLL PPD ID: 1234567890', 'Gusto Payroll'],
  ['ELECTRONIC WITHDRAWAL CITY OF SPRINGFIELD UTIL 120326', 'City of Springfield Util'],
  ['ELECTRONIC DEPOSIT STRIPE TRANSFER ST-A1B2C3D4E5', 'Stripe Transfer'],
  ['ELECTRONIC PMT PACIFIC GAS AND ELECTRIC WEB ID: 9944332211', 'Pacific Gas and Electric'],
  ['ACH DEBIT GUSTO PAYROLL 800-555-1234', 'Gusto Payroll'],
  ['ACH DEBIT COMCAST CABLE COMM 123456789 WEB ID: 0000123456', 'Comcast Cable Comm'],
  ['ACH CREDIT SQUARE INC SETTLEMENT 261203 CCD ID: 9424242424', 'Square Inc Settlement'],
  ['ACH DEBIT VERIZON WIRELESS PAYMENTS PPD ID: 2223330000', 'Verizon Wireless'],
  ['ACH DEBIT ADP WAGE PAY 0012345678 CCD ID: 1222333444', 'ADP Wage Pay'],
  ['ORIG CO NAME:INTUIT ORIG ID:9215986202 DESC DATE:120326 CO ENTRY DESCR:QBOOKS ONLSEC:CCD TRACE#:021000020123456 EED:261203 IND ID:4455667 IND NAME:SMITH CONSULTING TRN: 3370123456TC', 'Intuit'],
  ['ORIG CO NAME:STATE FARM RO 27 ORIG ID:9000313004 DESC DATE: CO ENTRY DESCR:SFPP SEC:PPD', 'State Farm Ro 27'],
  ['IRS USATAXPYMT 270367123456789 CCD ID: 3387702000', 'IRS Usataxpymt'],
  ['FRANCHISE TAX BD CASTTAXRFD 120326 PPD ID: 1111111111', 'Franchise Tax Bd Casttaxrfd'],
  ['STATE FARM INSURANCE 123 4567890 PPD ID: 9000313004', 'State Farm Insurance'],
  ['PREAUTHORIZED DEBIT ALLSTATE INS CO 8005551234', 'Allstate Ins Co'],
  // Card purchases: masks, dates, store numbers, references, city and state
  ['POS PURCHASE STARBUCKS #12345 SEATTLE WA', 'Starbucks Seattle'],
  ['POS PURCHASE BLUE BOTTLE COFFEE #0412 OAKLAND CA', 'Blue Bottle Coffee'],
  ['POS DEBIT SHELL OIL 57444 12/03 HOUSTON TX', 'Shell Oil'],
  ['DEBIT CARD PURCHASE XXXXX1234 AMAZON.COM*2K3L45 AMZN.COM/BILL WA', 'Amazon'],
  ['DEBIT CARD PURCHASE - HOME DEPOT #4521 ATLANTA GA', 'Home Depot'],
  ['CHECKCARD 1203 NETFLIX.COM 866-579-7172 CA', 'Netflix'],
  ['CHECKCARD 1129 JOES PIZZA SAN JOSE CA 24431064333100101234567', 'Joes Pizza'],
  ['PURCHASE AUTHORIZED ON 12/03 TRADER JOE S #552 PORTLAND OR S586337123456789 CARD 1234', "Trader Joe's"],
  ['PURCHASE AUTHORIZED ON 11/28 THE HOME DEPOT #0617 ST LOUIS MO S386332012345678 CARD 4321', 'The Home Depot'],
  ['RECURRING PAYMENT AUTHORIZED ON 12/01 ADOBE *CREATIVE CLD 800-833-6687 CA S466335123456789 CARD 1234', 'Adobe Creative'],
  ['DBT CRD 0412 12/03/26 OFFICE DEPOT #1123 DENVER CO C#1234', 'Office Depot Denver'],
  ['VISA DEBIT PURCHASE CARD 1234 LOWES #01234* LAS VEGAS NV', 'Lowes Las Vegas'],
  ['POS WITHDRAWAL 2026-12-03 KROGER #0391 COLUMBUS OH', 'Kroger Columbus'],
  ['DEBIT CARD PURCHASE *1234 SUNRISE BAKERY AND CAFE BOISE ID', 'Sunrise Bakery and Cafe'],
  ['CHECK CARD PURCHASE 12/02 ACE HARDWARE 00412 SALT LAKE CTY UT', 'Ace Hardware'],
  ['SQ *BLUE BOTTLE COFFEE', 'Blue Bottle Coffee'],
  ['TST* JOES DINER 98101', 'Joes Diner'],
  ['O\'REILLY AUTO PARTS #3312 BOISE ID', "O'Reilly Auto Parts"],
  ['MCDONALD\'S F1234 CHICAGO IL', "McDonald's Chicago"],
  ['WAL-MART #5521 DALLAS TX', 'Wal-Mart Dallas'],
  ['7-ELEVEN 34567 PHOENIX AZ', '7-Eleven Phoenix'],
  ['UBER *TRIP HELP.UBER.COM CA', 'Uber Trip'],
  ['LYFT *RIDE SUN 4PM 855-280-0278 CA', 'Lyft Ride'],
  ['GOOGLE *GSUITE_ACMECO CC@GOOGLE.COM CA', 'Google Gsuite'],
  ['APPLE.COM/BILL 866-712-7753 CA', 'Apple'],
  ['H&R BLOCK 0213 KANSAS CITY MO', 'H&R Block'],
  ['PAYPAL *EBAY', 'PayPal eBay'],
  ['CAFÉ LUMIÈRE 4521', 'Café Lumière'],
  // Checks keep their number
  ['CHECK 1005', 'Check 1005'],
  ['CHECK #1005', 'Check 1005'],
  ['CHECK 3607', 'Check 3607'],
  ['CHK 1005', 'Check 1005'],
  ['CHECK # 2210', 'Check 2210'],
  // Transfers keep their phrase and the account's last digits
  ['ONLINE TRANSFER TO CARD 1234', 'Online Transfer to Card 1234'],
  ['ONLINE TRANSFER TO CARD XXXXXXXXXXXX1234 REF #IB0X7GMH9Q 12/03', 'Online Transfer to Card x1234'],
  ['ONLINE TRANSFER FROM SAVINGS XXXXXX5678 TRANSACTION#: 12345678901', 'Online Transfer from Savings x5678'],
  ['MOBILE TRANSFER TO CHK 4321 CONF# 88231', 'Mobile Transfer to Chk 4321'],
  ['ONLINE BANKING TRANSFER TO CHECKING ...9876', 'Online Banking Transfer to Checking x9876'],
  ['WIRE TRANSFER OUT ACME SUPPLY LLC REF 20261203-00045', 'Wire Transfer Out Acme Supply LLC'],
  ['ZELLE PAYMENT TO JOHN SMITH JPM99A1B2C3D', 'Zelle Payment to John Smith'],
  ['ZELLE PAYMENT FROM MARIA GARCIA WFCT0ABC1234', 'Zelle Payment from Maria Garcia'],
  // Payments and bills
  ['VENMO PAYMENT 1023456789 WEB ID: 3264681992', 'Venmo'],
  ['PAYPAL INST XFER 1043229876543 WEB ID: PAYPALSI77', 'PayPal Inst Xfer'],
  ['COMCAST PAYMENT 123456', 'Comcast'],
  ['VERIZON WIRELESS PAYMENT', 'Verizon Wireless'],
  ['ONLINE PAYMENT THANK YOU', 'Online Payment Thank You'],
  ['CREDIT CARD PAYMENT', 'Credit Card Payment'],
  // Bank activity: a phrase stays, one bank word alone is no name
  ['MOBILE DEPOSIT', 'Mobile Deposit'],
  ['ATM WITHDRAWAL 4455 MAIN ST SEATTLE WA', 'ATM Withdrawal Main St Seattle'],
  ['ATM CASH DEPOSIT 12/03 1234 ELM ST', 'ATM Cash Deposit Elm St'],
  ['INTEREST PAYMENT', 'Interest Payment'],
  ['MONTHLY SERVICE FEE', 'Monthly Service Fee'],
  ['OVERDRAFT FEE FOR ITEM 1005', 'Overdraft Fee for Item'],
  ['DEPOSIT', null],
  ['DEPOSIT 12345', null],
  ['ONLINE', null],
  ['TRANSFER 99887766', null],
  ['#1234', null],
  ['', null],
  ['   ', null],
  // Already clean names keep their own capitals
  ['Clean Vendor Inc', 'Clean Vendor Inc'],
  ['ABC LLC', 'ABC LLC'],
  ['Bluff Hardware', 'Bluff Hardware'],
];

describe('cleanBankLineName', () => {
  it('has a table of at least 60 strings', () => {
    expect(TABLE.length).toBeGreaterThanOrEqual(60);
  });

  it.each(TABLE)('%s → %s', (raw, want) => {
    expect(clean(raw)).toBe(want);
  });

  it.each(TABLE.filter(([, w]) => w !== null))('is idempotent: %s', (raw) => {
    const once = clean(raw)!;
    expect(clean(once)).toBe(once);
  });

  it.each(TABLE)('never leaves one bank word alone: %s', (raw) => {
    const out = clean(raw);
    if (out === null) return;
    const words = out.split(' ');
    const generic = /^(ONLINE|MOBILE|CHECK|DEPOSIT|TRANSFER|PAYMENT|PURCHASE|DEBIT|CREDIT|CARD|ACH|POS|WITHDRAWAL|ELECTRONIC)$/i;
    expect(words.length === 1 && generic.test(words[0]!)).toBe(false);
  });

  // The owner's rule (Q-P26.1b): two or more name words in → two or more words out.
  it('never cuts two or more name words down to one (generated lines)', () => {
    const names = ['BLUE BOTTLE', 'ACME SUPPLY', 'RIVER CITY', 'SUNRISE BAKERY', 'NORTH STAR', 'GREEN LEAF', 'BLUFF HARDWARE', 'MAIN STREET'];
    const heads = ['', 'POS PURCHASE ', 'ACH DEBIT ', 'DEBIT CARD PURCHASE XXXX1234 ', 'CHECKCARD 1203 ', 'ELECTRONIC WITHDRAWAL ', 'PURCHASE AUTHORIZED ON 12/03 '];
    const tails = ['', ' #4411', ' 12/03', ' SEATTLE WA', ' SAN JOSE CA', ' PPD ID: 1234567890', ' REF#88231 PAYMENT', ' S586337123456789 CARD 1234', ' 800-555-1234 TX'];
    for (const n of names) for (const h of heads) for (const t of tails) {
      const out = clean(`${h}${n}${t}`);
      expect(out, `${h}${n}${t}`).not.toBeNull();
      expect(out!.split(' ').length, `${h}${n}${t} → ${out}`).toBeGreaterThanOrEqual(2);
      expect(clean(out!), `${h}${n}${t}`).toBe(out);
    }
  });

  it('leaves the history-key cleaner alone (learned history keeps matching)', () => {
    expect(cleanBankDescription('ONLINE TRANSFER TO CARD')).toBe('Online Transfer To Card');
    expect(cleanBankDescription('COMCAST PAYMENT 123456')).toBe('Comcast');
  });
});

describe('builtInCleanerOn', () => {
  const before = { cleaner: process.env['FEED_NAME_CLEANER'] };
  afterEach(() => {
    if (before.cleaner === undefined) delete process.env['FEED_NAME_CLEANER']; else process.env['FEED_NAME_CLEANER'] = before.cleaner;
  });

  it('follows FEED_NAME_CLEANER, else the install kind (off on a server)', () => {
    process.env['FEED_NAME_CLEANER'] = 'builtin';
    expect(builtInCleanerOn()).toBe(true);
    process.env['FEED_NAME_CLEANER'] = 'LEGACY';
    expect(builtInCleanerOn()).toBe(false);
    delete process.env['FEED_NAME_CLEANER'];
    expect(builtInCleanerOn()).toBe(false);
  });
});
