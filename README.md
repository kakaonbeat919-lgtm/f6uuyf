# USDT (BEP20) Monthly Subscription System

## Kaise kaam karta hai

1. Customer `frontend/subscribe.html` khol ke wallet connect karta hai
2. Ek baar **capped approval** deta hai (12 mahine ka max, unlimited NAHI)
3. **Turant pehla payment (100 USDT) charge hota hai** — approve karte hi
4. Uske baad har mahine, **usi date se**, backend automatically agla payment khींch leta hai (fixed calendar date nahi — har customer ka apna cycle date, jab usne subscribe kiya tha)
5. Customer kabhi bhi cancel/revoke kar sakta hai

## SETUP STEPS (zaroori, in order)

### 1. Ek naya "spender" wallet banao
- Ye wallet tumhara MAIN shop wallet se ALAG hona chahiye — sirf isi kaam ke liye
- Isi wallet ka address customers ko approve karna hoga
- Isi wallet mein hamesha thoda BNB (gas ke liye) rakhna hoga — jaise 0.02-0.05 BNB, aur monthly refill karna padega jitne customers utni hi gas fee lagegi

### 2. Backend deploy karo (Render pe "Web Service" ke through, static site nahi)
- `backend/` folder ko GitHub repo mein daalo
- Render pe "New +" → "Web Service" → apna repo connect karo
- Environment variables mein `.env.example` jaisi values daalo (real .env file kabhi GitHub pe mat daalna)
- `SPENDER_PRIVATE_KEY` — apne naye spender wallet ki private key (Render ke "Environment" secrets mein daalo, code mein kabhi mat likhna)
- Deploy hone ke baad backend ka URL milega (jaisa `xyz.onrender.com`)

### 3. Frontend update karo
- `frontend/subscribe.html` mein:
  - `BACKEND_URL` ko apne deployed backend ke URL se replace karo
  - `SPENDER_ADDRESS` ko apne spender wallet ke address se replace karo (private key nahi, sirf address)
- Isko bhi Render/Netlify pe static site ki tarah deploy karo (jaisa pehle wala page)

### 4. Test karo
- Apna khud ka test wallet use karo, chhoti MONTHLY_AMOUNT (jaise 1 USDT) rakh ke pehle test karo
- Backend ke `/api/run-billing-now` endpoint ko manually POST karke dekho billing cycle sahi chal raha hai ya nahi
- Real customers ke liye jaane se pehle kaafi baar test karo

### 5. Telegram admin bot setup (naya)
1. Telegram pe **@BotFather** ko message karo → `/newbot` → naam do → tumhe ek **token** milega
2. Apna Telegram numeric ID pata karo — **@userinfobot** ko message karo, wo tumhara ID bata dega
3. Render ke Environment Variables mein daalo:
   - `TELEGRAM_BOT_TOKEN` — jo BotFather ne diya
   - `ADMIN_TELEGRAM_ID` — tumhara khud ka ID
   - `TOTAL_CAP` — jitna max lifetime cap rakha hai (jaise `1200`)
4. Backend redeploy karo — bot automatically start ho jayega

**Bot commands (sirf tumhare Telegram account se kaam karenge, koi aur use nahi kar sakta):**
- `/list` — sabhi subscribers dekho (status, amount, ab tak kitna charge hua)
- `/cancel <address>` — kisi customer ka auto-billing band karo
- `/resume <address>` — dobara start karo
- `/status <address>` — ek customer ka poora detail
- `/charge <address> <amount>` — turant manually kisi se amount kat lo (lifetime cap se zyada nahi jaa sakta, aur customer ke real balance/allowance ke andar hi rahega)

Har automatic monthly charge hone pe, ya fail hone pe, bot tumhe khud message bhi karega — taaki tum hamesha updated raho.


1. **`SPENDER_PRIVATE_KEY` kabhi kisi ko mat dikhana, na GitHub pe daalna.** Jiske paas ye key hai, wo un sab customers ka approved paisa nikaal sakta hai jinhone approve kiya hai.
2. **Amount hamesha capped rakhna** (jaise 12 mahine tak), kabhi unlimited mat karna — customers ka bharosa aur unki safety dono isi pe depend karti hai.
3. **Spender wallet mein sirf utna hi paisa/BNB rakho jitna zaroori hai** — isko apna main savings wallet mat banao.
4. **Customers ko clearly batao** ki wo kya approve kar rahe hain, kitna, aur kaise cancel karein.
5. Ye system genuinely tabhi "subscription" hai jab customer ko clear pata ho aur wo apni marzi se approve kare — bina bataye ya confuse karke approve karwana fraud ban jata hai.

## Files
- `backend/server.js` — API + monthly cron job
- `backend/package.json` — dependencies
- `backend/.env.example` — copy to `.env`, fill real values
- `frontend/subscribe.html` — customer-facing subscribe page
