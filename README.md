# Classroom Remote

Students control the classroom slides from their own phone: Next / Previous, a laser pointer, and black screen.
The teacher runs a small app on the classroom PC that shows a QR code, manages the queue, presses the slide keys
and draws the laser dot on top of the slideshow.

```
Phones (browser)  <--internet-->  Relay server (server/)  <--internet-->  Host app on classroom PC (host/)
```

| Folder | What it is | Runs where |
|---|---|---|
| `server/` | Node + Socket.IO relay, and the phone web app (`server/public/`) | Your laptop for testing, a cloud host later |
| `host/` | Electron app: control window + laser overlay + key presser | The Windows classroom PC |

---

## For teachers: just use the app (no terminal)

1. Copy **`Classroom-Remote-0.1.0.exe`** to the classroom PC (USB stick, email, Google Drive…).
2. Double-click it. The first start takes a few seconds.
   - Windows may say **"Windows protected your PC"** (the app isn't signed yet): click **More info → Run anyway**.
   - If the Windows firewall asks, click **Allow**.
3. Click **Start session**. After a few seconds a QR code appears.
4. Students scan it with their phone camera, type their name, and wait for their turn.
5. Start your slideshow (PowerPoint: **F5**) and **click on it once**.
6. In the app, click **Start next presenter**. That student's phone now controls the slides and the laser.

The app connects to the Classroom Remote server at **https://classroom-remote.onrender.com** (free Render.com
plan, set up from `render.yaml` in this repository). The free server sleeps when nobody uses it; the app wakes it
when it opens, which can take up to a minute. To use a different server: **Advanced: change server**.

---

## For developers: build the app yourself

```powershell
cd host
npm install
npm run dist
```

The Windows installer and a single-file version appear in `host\dist\`. GitHub also builds them automatically
on every push (Actions tab → latest run → Artifacts).

The steps below are the manual developer setup (separate server + tunnel), useful for changing the code.

---

## 1. Install once (Windows)

Open **PowerShell** and run these one at a time:

```powershell
winget install OpenJS.NodeJS.LTS
```

```powershell
winget install --id Cloudflare.cloudflared
```

Close PowerShell and open it again (so it finds the new programs), then check:

```powershell
node -v
```

```powershell
cloudflared --version
```

Then install the project's packages (put the project folder wherever you like, e.g. `C:\Users\<you>\classroom-remote`):

```powershell
cd C:\Users\<you>\classroom-remote\server
npm install
```

```powershell
cd C:\Users\<you>\classroom-remote\host
npm install
```

## 2. Run it (three PowerShell windows)

**Window 1 – the relay server**

```powershell
cd C:\Users\<you>\classroom-remote\server
npm start
```

You should see `Classroom Remote relay running on http://localhost:3000`.

**Window 2 – an HTTPS address for your phone** (free Cloudflare quick tunnel, no account needed)

```powershell
cloudflared tunnel --url http://localhost:3000
```

It prints an address like `https://something-random-words.trycloudflare.com`. Copy it.
Why: phones only allow "keep screen awake" (and later the gyroscope) on **https** pages, and the tunnel also
gets around university Wi-Fi that blocks phone-to-laptop traffic. The address changes every time you restart it.

**Window 3 – the host app**

```powershell
cd C:\Users\<you>\classroom-remote\host
npm start
```

In the window that opens, paste the `https://…trycloudflare.com` address into **Server address** and click
**Start session**. A QR code and a 6-letter code appear.

## 3. Test with your phone

1. Scan the QR code with your phone camera (or open the tunnel address and type the code).
2. Enter your name → you get a PIN and a place in the queue.
3. On the laptop, click **Start next presenter**. Your phone buzzes and turns into the remote.
4. Open a PowerPoint file and start the slideshow (**F5**). **Click on the slideshow once.**
   The host window's top bar should now say `Keys go to: PowerPoint Slide Show – …`.
5. Press **Next** / **Prev** on your phone. Drag on the touchpad: a red dot appears on the laptop screen.
6. Press **Test laser** in the host window any time to check that the overlay is visible.

Testing alone with a second "student": open the same tunnel address in Chrome on the laptop, press **F12**,
then the phone icon (device mode), and join with another name.

## How it works

- **Security:** every Next/Prev/Black command carries the student's secret token **and** PIN; the server only
  accepts it from the student whose turn it is. Teacher actions need a secret that only the host app has.
  Names are always shown as plain text. Codes stop working when the session ends (or 15 min after the
  host app disconnects). Wrong PINs: 5 tries, then a 1-minute lock.
- **Rate limit:** at most one slide command every 350 ms, so spamming Next can't skip 20 slides.
- **Laser:** the phone sends `[x, y]` (0–1) at most 30×/s, only the newest point ("volatile" messages are
  dropped instead of queued, so it never lags behind). The overlay redraws every frame and glides the dot
  toward the newest point, which hides network jitter.
- **Trackpad vs Direct:** Trackpad (default) works like a laptop touchpad – the dot stays put and moves with your
  finger, no jumping. Direct maps the pad straight onto the screen.
- **Vibration (silent, no sound):**
  - Android (Samsung etc.): tiny ticks while the laser moves, a bump at the screen edge, a buzz on every button,
    a pattern when your turn starts.
  - iPhone (iOS 18+): a haptic click on every button tap. iOS does not allow websites to vibrate during a drag,
    so there are no laser ticks on iPhone. (Technique from the open-source
    [ios-haptics](https://github.com/tijnjh/ios-haptics) package, MIT.)
  - A **Vibration on/off** button is on the remote screen.
- **Screen stays awake** while you're in a session (Screen Wake Lock API; Android Chrome/Samsung Internet,
  iPhone Safari 16.4+).
- **Key presses:** one hidden PowerShell process is started when the app opens and kept running; it calls
  Windows' `keybd_event` (Right / Left / B). It remembers the last window that isn't ours (your slideshow) and
  switches back to it if you clicked the host window in between.

## Tests

```powershell
cd C:\Users\<you>\classroom-remote\server
npm test
```

## Troubleshooting

| Problem | Fix |
|---|---|
| Next does nothing | Click on the slideshow once. Check `Keys go to:` in the host app's top bar. |
| The laser dot isn't visible | Press **Test laser**. If you use two screens, pick the right one in **Laser on**. |
| Phone says "Cannot reach the server" | Is window 1 still running? Did the tunnel address change? |
| Host app says "Could not reach the server" | Check the address; it must start with `https://` or `http://`. |
| No vibration on Android | Check the phone isn't in power-saving mode and that **Vibration on** is shown. |
| PowerPoint shows key tips (letters) | Rare: click on the slideshow again so it has focus. |

## Open-source packages used

[Express](https://expressjs.com) · [Socket.IO](https://socket.io) · [Electron](https://www.electronjs.org) ·
[node-qrcode](https://github.com/soldair/node-qrcode) – all MIT licensed.
