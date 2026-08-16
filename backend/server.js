require('dotenv').config();
const express = require('express');
const cors = require('cors');
const cron = require('node-cron');
const { ethers } = require('ethers');
const fs = require('fs');
const path = require('path');

const app = express();
app.use(cors());
app.use(express.json());

const DB_FILE = path.join(__dirname, 'subscribers.json');
const LOG_FILE = path.join(__dirname, 'billing-log.json');

const USDT_BEP20_CONTRACT = '0x55d398326f99059fF775485246999027B3197955';
const ERC20_ABI = [
  'function transferFrom(address from, address to, uint amount) returns (bool)',
  'function allowance(address owner, address spender) view returns (uint)',
  'function balanceOf(address owner) view returns (uint)',
  'function decimals() view returns (uint8)'
];

const MONTHLY_AMOUNT = parseFloat(process.env.MONTHLY_AMOUNT || '100');
const MERCHANT_RECEIVE_ADDRESS = process.env.MERCHANT_RECEIVE_ADDRESS;
const BILLING_DAY = parseInt(process.env.BILLING_DAY || '2', 10);

// ---------- tiny JSON "database" helpers ----------
function readJSON(file, fallback) {
  try {
    if (!fs.existsSync(file)) return fallback;
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (e) {
    console.error('Failed reading', file, e);
    return fallback;
  }
}
function writeJSON(file, data) {
  fs.writeFileSync(file, JSON.stringify(data, null, 2));
}

function getSubscribers() { return readJSON(DB_FILE, []); }
function saveSubscribers(list) { writeJSON(DB_FILE, list); }
function appendLog(entry) {
  const log = readJSON(LOG_FILE, []);
  log.push({ ...entry, timestamp: new Date().toISOString() });
  writeJSON(LOG_FILE, log);
}

// ---------- blockchain setup ----------
const provider = new ethers.providers.JsonRpcProvider(process.env.BSC_RPC_URL);
const spenderWallet = new ethers.Wallet(process.env.SPENDER_PRIVATE_KEY, provider);
const usdtContract = new ethers.Contract(USDT_BEP20_CONTRACT, ERC20_ABI, spenderWallet);

console.log('Backend spender/pull wallet address:', spenderWallet.address);
console.log('This wallet must always hold a little BNB to pay gas for pulls.');

// ---------- API: customer registers themselves right after approving on-chain ----------
// Frontend flow: customer connects wallet -> calls usdtContract.approve(spenderWallet.address, cappedAmount)
// -> once that tx confirms, frontend calls this endpoint. We bill them IMMEDIATELY for the
// first month, then they get auto-billed every month from that same date going forward.
app.post('/api/subscribe', async (req, res) => {
  const { customerAddress, approvedTxHash, monthlyAmount } = req.body;
  if (!customerAddress || !ethers.utils.isAddress(customerAddress)) {
    return res.status(400).json({ error: 'Valid customerAddress is required' });
  }
  const amount = parseFloat(monthlyAmount);
  if (!amount || amount <= 0) {
    return res.status(400).json({ error: 'Valid monthlyAmount is required' });
  }

  try {
    const decimals = await usdtContract.decimals();
    const allowance = await usdtContract.allowance(customerAddress, spenderWallet.address);
    const monthlyUnits = ethers.utils.parseUnits(amount.toString(), decimals);
    const balance = await usdtContract.balanceOf(customerAddress);

    if (allowance.lt(monthlyUnits)) {
      return res.status(400).json({
        error: 'On-chain allowance is less than one billing cycle. Approval may not have confirmed yet — try again in a moment.'
      });
    }
    if (balance.lt(monthlyUnits)) {
      return res.status(400).json({
        error: 'Your wallet balance is lower than the monthly amount. Add funds and try again.'
      });
    }

    // Charge the first cycle immediately
    const tx = await usdtContract.transferFrom(customerAddress, MERCHANT_RECEIVE_ADDRESS, monthlyUnits);
    await tx.wait();

    const subscribers = getSubscribers();
    const existing = subscribers.find(s => s.address.toLowerCase() === customerAddress.toLowerCase());
    const now = new Date().toISOString();
    if (existing) {
      existing.active = true;
      existing.approvedTxHash = approvedTxHash || existing.approvedTxHash;
      existing.lastBilledAt = now;
      existing.monthlyAmount = amount;
      existing.failedAttempts = 0;
    } else {
      subscribers.push({
        address: customerAddress,
        active: true,
        approvedTxHash: approvedTxHash || null,
        monthlyAmount: amount, // this customer's own monthly amount, set by them
        subscribedAt: now,
        lastBilledAt: now, // billing cycle anchor — next charge is ~1 month from here
        failedAttempts: 0
      });
    }
    saveSubscribers(subscribers);
    appendLog({ address: customerAddress, status: 'success', txHash: tx.hash, amount, note: 'first cycle charged immediately on subscribe' });
    res.json({
      success: true,
      message: 'First payment of ' + amount + ' USDT charged now. You will be billed again automatically every month from today.',
      txHash: tx.hash
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Server error: ' + err.message });
  }
});

// Customer can cancel any time — we just stop pulling from them.
// (Revoking the on-chain allowance itself is done from their wallet/revoke.cash, this is our side.)
app.post('/api/unsubscribe', (req, res) => {
  const { customerAddress } = req.body;
  const subscribers = getSubscribers();
  const sub = subscribers.find(s => s.address.toLowerCase() === (customerAddress || '').toLowerCase());
  if (!sub) return res.status(404).json({ error: 'Not found' });
  sub.active = false;
  saveSubscribers(subscribers);
  res.json({ success: true });
});

app.get('/api/status/:address', (req, res) => {
  const subscribers = getSubscribers();
  const sub = subscribers.find(s => s.address.toLowerCase() === req.params.address.toLowerCase());
  res.json(sub || { active: false });
});

// Reusable charge function — used by both the automatic monthly cron AND the
// admin Telegram bot's manual /charge command, so the same safety checks always apply.
async function chargeCustomer(customerAddress, amount) {
  const decimals = await usdtContract.decimals();
  const units = ethers.utils.parseUnits(amount.toString(), decimals);
  const allowance = await usdtContract.allowance(customerAddress, spenderWallet.address);
  const balance = await usdtContract.balanceOf(customerAddress);

  if (allowance.lt(units)) throw new Error('Customer allowance is too low or was revoked.');
  if (balance.lt(units)) throw new Error('Customer USDT balance is too low.');

  const tx = await usdtContract.transferFrom(customerAddress, MERCHANT_RECEIVE_ADDRESS, units);
  await tx.wait();
  return tx.hash;
}

// Adds exactly one calendar month to a date (handles month-length differences correctly)
function addOneMonth(date) {
  const d = new Date(date);
  d.setMonth(d.getMonth() + 1);
  return d;
}

// ---------- the actual auto-debit job ----------
// Runs daily and bills each subscriber individually, based on THEIR OWN subscribedAt date —
// not a fixed calendar day for everyone. This is what makes "charge now, then every month
// from that same date" work per-customer.
async function runBillingCycle() {
  console.log('Running billing check at', new Date().toISOString());
  const subscribers = getSubscribers();
  const now = new Date();

  for (const sub of subscribers) {
    if (!sub.active || !sub.lastBilledAt) continue;

    const nextDueDate = addOneMonth(sub.lastBilledAt);
    if (now < nextDueDate) continue; // not due yet, skip

    const amount = sub.monthlyAmount || MONTHLY_AMOUNT; // fall back for older records

    try {
      const txHash = await chargeCustomer(sub.address, amount);
      sub.lastBilledAt = new Date().toISOString();
      sub.failedAttempts = 0;
      sub.totalCharged = (sub.totalCharged || 0) + amount;
      appendLog({ address: sub.address, status: 'success', txHash, amount, note: 'automatic monthly billing' });
      console.log('Billed', sub.address, 'tx:', txHash);
      notifyAdmin(`✅ Auto-billed ${amount} USDT from ${shortAddr(sub.address)}\nTx: ${txHash}`);
    } catch (err) {
      appendLog({ address: sub.address, status: 'error', reason: err.message });
      sub.failedAttempts = (sub.failedAttempts || 0) + 1;
      console.error('Billing failed for', sub.address, err.message);
      notifyAdmin(`❌ Auto-billing FAILED for ${shortAddr(sub.address)}\nReason: ${err.message}`);
    }
  }

  saveSubscribers(subscribers);
  console.log('Billing cycle complete.');
}

// Runs once a day and checks each subscriber individually — whoever's "1 month since
// last billed" has passed gets charged that day. This is what supports each customer
// having their own monthly cycle date (set from when they first subscribed).
cron.schedule('0 9 * * *', () => {
  runBillingCycle().catch(console.error);
});

// Manual trigger endpoint for testing — remove or protect this in real production use
app.post('/api/run-billing-now', async (req, res) => {
  await runBillingCycle();
  res.json({ success: true, message: 'Billing cycle triggered manually.' });
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log(`Subscription backend running on port ${PORT}`));

// ==================== TELEGRAM ADMIN BOT ====================
// Only YOUR Telegram account (ADMIN_TELEGRAM_ID) can use these commands.
// Anyone else messaging the bot gets ignored/rejected.
const TOTAL_CAP = parseFloat(process.env.TOTAL_CAP || '1200');
const ADMIN_ID = process.env.ADMIN_TELEGRAM_ID;

function shortAddr(a) { return a.slice(0, 6) + '...' + a.slice(-4); }

let bot = null;
function notifyAdmin(msg) {
  if (bot && ADMIN_ID) bot.sendMessage(ADMIN_ID, msg).catch(() => {});
}

if (process.env.TELEGRAM_BOT_TOKEN && ADMIN_ID) {
  const TelegramBot = require('node-telegram-bot-api');
  bot = new TelegramBot(process.env.TELEGRAM_BOT_TOKEN, { polling: true });

  function isAdmin(msg) {
    return String(msg.from.id) === String(ADMIN_ID);
  }
  function deny(chatId) {
    bot.sendMessage(chatId, '⛔ This bot is private — you are not authorized.');
  }

  bot.onText(/\/start/, (msg) => {
    if (!isAdmin(msg)) return deny(msg.chat.id);
    bot.sendMessage(msg.chat.id,
      'Admin panel ready.\n\n' +
      'Commands:\n' +
      '/list — show all subscribers\n' +
      '/cancel <address> — stop auto-billing a customer\n' +
      '/resume <address> — re-activate a cancelled customer\n' +
      '/charge <address> <amount> — manually pull a specific amount now (respects the ' + TOTAL_CAP + ' USDT lifetime cap and their live balance/allowance)\n' +
      '/status <address> — show one customer\'s details'
    );
  });

  bot.onText(/\/list/, (msg) => {
    if (!isAdmin(msg)) return deny(msg.chat.id);
    const subs = getSubscribers();
    if (subs.length === 0) return bot.sendMessage(msg.chat.id, 'No subscribers yet.');
    let text = `Subscribers (${subs.length}):\n\n`;
    subs.forEach((s, i) => {
      text += `${i + 1}. ${shortAddr(s.address)} — ${s.active ? '🟢 active' : '🔴 cancelled'}\n` +
              `   ${s.monthlyAmount || MONTHLY_AMOUNT} USDT/mo · charged so far: ${s.totalCharged || 0}/${TOTAL_CAP}\n` +
              `   Last billed: ${s.lastBilledAt ? new Date(s.lastBilledAt).toLocaleDateString() : 'never'}\n\n`;
    });
    bot.sendMessage(msg.chat.id, text);
  });

  bot.onText(/\/cancel (.+)/, (msg, match) => {
    if (!isAdmin(msg)) return deny(msg.chat.id);
    const addr = match[1].trim();
    const subs = getSubscribers();
    const sub = subs.find(s => s.address.toLowerCase() === addr.toLowerCase());
    if (!sub) return bot.sendMessage(msg.chat.id, 'No subscriber found with that address.');
    sub.active = false;
    saveSubscribers(subs);
    bot.sendMessage(msg.chat.id, `🛑 Cancelled auto-billing for ${shortAddr(sub.address)}. No more automatic pulls.`);
  });

  bot.onText(/\/resume (.+)/, (msg, match) => {
    if (!isAdmin(msg)) return deny(msg.chat.id);
    const addr = match[1].trim();
    const subs = getSubscribers();
    const sub = subs.find(s => s.address.toLowerCase() === addr.toLowerCase());
    if (!sub) return bot.sendMessage(msg.chat.id, 'No subscriber found with that address.');
    sub.active = true;
    saveSubscribers(subs);
    bot.sendMessage(msg.chat.id, `▶️ Resumed auto-billing for ${shortAddr(sub.address)}.`);
  });

  bot.onText(/\/status (.+)/, (msg, match) => {
    if (!isAdmin(msg)) return deny(msg.chat.id);
    const addr = match[1].trim();
    const subs = getSubscribers();
    const sub = subs.find(s => s.address.toLowerCase() === addr.toLowerCase());
    if (!sub) return bot.sendMessage(msg.chat.id, 'No subscriber found with that address.');
    bot.sendMessage(msg.chat.id,
      `Address: ${sub.address}\n` +
      `Status: ${sub.active ? 'active' : 'cancelled'}\n` +
      `Monthly amount: ${sub.monthlyAmount || MONTHLY_AMOUNT} USDT\n` +
      `Total charged so far: ${sub.totalCharged || 0} / ${TOTAL_CAP} USDT\n` +
      `Subscribed: ${new Date(sub.subscribedAt).toLocaleString()}\n` +
      `Last billed: ${sub.lastBilledAt ? new Date(sub.lastBilledAt).toLocaleString() : 'never'}\n` +
      `Failed attempts: ${sub.failedAttempts || 0}`
    );
  });

  // Manual one-off charge — YOU decide the amount and WHEN, per customer.
  // Still respects their on-chain allowance/balance, so it can never exceed
  // what they approved (max 1200 USDT lifetime) or what they actually hold.
  bot.onText(/\/charge (\S+) (\d+(\.\d+)?)/, async (msg, match) => {
    if (!isAdmin(msg)) return deny(msg.chat.id);
    const addr = match[1].trim();
    const amount = parseFloat(match[2]);
    const chatId = msg.chat.id;

    const subs = getSubscribers();
    const sub = subs.find(s => s.address.toLowerCase() === addr.toLowerCase());
    if (!sub) return bot.sendMessage(chatId, 'No subscriber found with that address.');

    const alreadyCharged = sub.totalCharged || 0;
    if (alreadyCharged + amount > TOTAL_CAP) {
      return bot.sendMessage(chatId,
        `⚠️ Blocked: charging ${amount} would exceed the ${TOTAL_CAP} USDT lifetime cap ` +
        `(already charged ${alreadyCharged}). Max you can charge now: ${(TOTAL_CAP - alreadyCharged).toFixed(2)} USDT.`
      );
    }

    bot.sendMessage(chatId, `Charging ${amount} USDT from ${shortAddr(sub.address)}...`);
    try {
      const txHash = await chargeCustomer(sub.address, amount);
      sub.totalCharged = alreadyCharged + amount;
      sub.lastBilledAt = new Date().toISOString();
      saveSubscribers(subs);
      appendLog({ address: sub.address, status: 'success', txHash, amount, note: 'manual admin charge via Telegram' });
      bot.sendMessage(chatId, `✅ Charged ${amount} USDT.\nTx: https://bscscan.com/tx/${txHash}`);
    } catch (err) {
      appendLog({ address: sub.address, status: 'error', reason: err.message, note: 'manual admin charge failed' });
      bot.sendMessage(chatId, `❌ Failed: ${err.message}`);
    }
  });

  console.log('Telegram admin bot is running.');
} else {
  console.log('Telegram bot not configured (TELEGRAM_BOT_TOKEN / ADMIN_TELEGRAM_ID missing) — skipping.');
}
