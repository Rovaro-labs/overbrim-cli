# overbrim

Two programs for the Overbrim iPhone app, both run on your computer:

- `overbrim` puts the page or game you are building on your iPhone, full screen: run it in the project's folder
  and read the QR code with the camera.
- `overbrim mcp` lets an AI assistant (Claude Code, Claude Desktop, any MCP client) drive the app: open a page, look
  at it, tap and drag, read its console, measure how it runs, record the screen.

Everything stays on your own network unless you ask for `--tunnel`.

The app: [Overbrim on the App Store](https://apps.apple.com/app/overbrim-web-gaming/id6834595009) (iPhone).

## See your dev server on the iPhone

With the dev server running (Vite, Next, anything on a local port):

```sh
npx overbrim            # finds it on the usual ports
npx overbrim 5173       # or tell it the port, or the address: http://localhost:5173/some/page
```

It prints a QR code. Read it with the iPhone's camera and the page opens in Overbrim. The dev server needs no
change: most only listen on the computer itself, so a small bridge carries it to the network, hot reload included.

The first time, Overbrim asks whether to use this computer as its dev server (for reports and for an assistant to
drive the phone); "Only open the page" skips that. The app has one dev server at a time, so saying yes takes the
place of one set before. Once paired, the code opens the page without asking, and with the app open the page
opens by itself, without the code.

- `--host <address>`: the address the iPhone reaches this computer at, when the one it picked is not the right one
  (a VPN or a virtual network can come first).
- `--tunnel`: also gives the page an **https** address, through a Cloudflare quick tunnel (needs the `cloudflared`
  program). Browsers only allow motion sensors, the camera and service workers over https, so a page that uses them
  needs this. It is off unless you ask, because the page is then on the internet for as long as the command runs:
  the address is random and the link carries a key (without it the answer is 403), but anyone you give the whole
  link to can open it. Stopping the command closes the tunnel.
- `--no-send`: do not open the page by itself on a paired iPhone.

The bridge only answers to the address it gave you (the computer's own, or the tunnel's), so another site cannot
reach your dev server through it.

## Let an assistant drive the app

1. Add it to your assistant. Claude Code: `claude mcp add overbrim -- npx overbrim mcp`. Others:

   ```json
   { "mcpServers": { "overbrim": { "command": "npx", "args": ["overbrim", "mcp"] } } }
   ```

2. Open <http://localhost:9124/> on the computer and read the QR code with the iPhone's camera. Overbrim asks
   before it saves anything; saying yes turns on remote control for this computer.
3. Keep Overbrim open on the phone, on the same network as the computer, and ask your assistant to try a page. It
   can give the dev server's own address (`http://localhost:5173`): the bridge is put in between for it.

The pairing page only answers to the computer itself, because it carries the token the app uses. The token is kept
in `~/.config/overbrim-mcp/token`, so the phone stays paired; delete the file to start over. `overbrim` and
`overbrim mcp` can run at the same time (and so can two assistants): the one that starts second works through the
first.

## Settings (environment variables)

- `OVERBRIM_PORT`: port to listen on (9124).
- `OVERBRIM_HOST`: address the iPhone reaches this computer at (the first address of the local network).
- `OVERBRIM_BIND`: address to listen on (every network of this computer).
- `OVERBRIM_DIR`: where the videos and the reports sent from the app's menu are kept (`~/Overbrim`).

## Tools

Thirteen tools, kept few and terse because an assistant pays for their definitions (about 7,500 characters) and for
every answer in tokens. Answers are one line of JSON, or plain words.

| Tool | What it does |
| --- | --- |
| `status` | Connected or how to pair; the page's url, title, size and fps. `detail` for everything. |
| `owner` | `say` / `done` (a light at the Dynamic Island tells the person a task is running: bracket every task) and `ask` (a question on the phone). |
| `page` | `open`, `reload` (`no_cache`), `close`, `auto_reload`, `offline`, and the display: `screen_size`, `user_agent`, `orientation`, `appearance`, `reduce_motion`. |
| `evaluate` | JavaScript in the page; the result is cut at `max_chars` (8000; 0 = whole). |
| `wait` | Waits inside the page until `js` is truthy, `text` is visible or `selector` is shown (`gone` for the opposite); `ms` is a plain pause. Uses the real timers, so it works with the clock paused, and carries on through a load or reload. |
| `screenshot` | 400 pixels wide by default. `grid`, `crop` [x, y, width, height] in page points, `if_changed`, and `frames` (a sheet of pictures a moment apart). |
| `touch` | `tap`, `touch` (a finger held down) and `drag` (one path per finger: a swipe, a pinch), and `record` / `replay` of the owner's own touches. |
| `input` | `key`, `gamepad`, `tilt`. |
| `time` | The page's clock: `speed`, `paused`, `step`, `off`. |
| `game` | The game bridge: state without arguments, or run an `action`. |
| `inspect` | `what`: `elements`, `console`, `requests`, `performance`; the last 30 lines unless `last` says otherwise. |
| `capture` | Files: `video_seconds`, `store` (App Store screenshots), `reports`. |
| `sequence` | Several of the above in one call: `steps` of `{ tool, args }`; answers the last step and those marked `keep`; stops at the first that fails and says which and why. |

Spending few tokens:

- Chain with `sequence` instead of one call per step, and `wait` for a condition instead of asking again and again:
  `{"steps":[{"tool":"touch","args":{"tap":[195,420]}},{"tool":"wait","args":{"text":"Score"}},{"tool":"screenshot","args":{"crop":[0,0,390,120]}}]}`
- A picture costs by its area: keep the default 400 pixels, and `crop` what matters, which costs a fraction of
  that and shows it in more detail. `crop` asks the app for a PNG and cuts it here (the answer is a PNG).
- `screenshot` with `if_changed` answers `unchanged` instead of the picture when the screen equals the last picture
  sent with `if_changed` (same area, width and grid); when it differs it adds where (`changed 3.1 %, within
  [x,y,w,h]`, a rectangle to `crop` next time). `tolerance` is the percent of pixels allowed to differ (0). A picture
  sent without `if_changed` forgets the last one. `frames` cannot be cropped or compared yet (that needs the app).
- Prefer `game` or `inspect` to a picture when words will do.

Taps, held fingers, drags and replays are events sent to the page (pointer, touch and mouse events), not fingers on
the glass: a page that only trusts real input (`event.isTrusted`) ignores them, and the browser's own scrolling and
zoom do not follow them. Games and apps that listen to those events, which is nearly all, cannot tell the difference.

## Game bridge

A game drawn on a canvas tells an assistant nothing: it can only look at pictures and guess. A game can instead
say what is going on and offer its own controls, with one object:

```js
window.overbrimGame = {
  about: 'Bouncing ball. The score goes up on every bounce.',   // optional, a line for the assistant
  state: () => ({ running, score, ball: { x, y } }),            // anything JSON can carry; may be async
  actions: {                                                    // optional; may take arguments and be async
    start() { … },
    moveBall(x) { … },
  },
};
```

`game` returns `about`, the names of the actions and what `state()` gives; with `action` it runs one and returns
its result and the new state. Nothing else is needed, and the object does nothing outside Overbrim.

## Licence

MIT. See `LICENSE`.
