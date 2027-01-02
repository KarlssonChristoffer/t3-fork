# Agents' T3OS screens in T3 Code

On a computer with T3OS every agent gets a screen of its own. This shows it beside the thread, as the panel "Computer" next to Browser and Device. Watching
only: nothing you do in the panel reaches the agent.

```
panel (apps/web/src/personal/AgentScreenPanel.tsx) -> T3's tunnel (/api/preview/tunnel) -> t3os-screen.py on that computer -> the agent's X display
```

T3's own server is unchanged. On the computer with T3OS, as the user that runs T3: `./install.sh`, then `./install.sh status` or `./install.sh remove`.
Needs `ffmpeg` and `python3`. Test: `python3 t3os-screen.test.py` (needs Xvfb).

The choice "Computer" is offered only where the program answers. After an install that takes up to five minutes, or a reconnect. It also needs:

- T3's setting "Preview tunnel" on that computer. It is on unless somebody turned it off.
- A T3 that is paired with that computer. The page that the computer itself serves (port 3773) has no tunnel to use.

Who can see a screen:

- It finds the screen by the agent's session id, which T3 knows as the thread's `nativeThreadRef`. That keeps threads apart for the eye. It is no wall: whoever
  may use T3's tunnel may open a terminal there too.
- It listens on 127.0.0.1 and lets in only the account it runs as. That doesn't keep other accounts on that computer away from the screens: T3OS starts them
  without X authorization (`-auth`), so any local account can read and steer them directly. Give no untrusted account a place there before T3OS changes that.
- It captures only while a panel is open and answers. A panel that falls silent, such as when its laptop sleeps, is let go after 35 seconds.
- The record format and the panel's place are those of pingdotgg/t3code#54979. If that gets into T3 Code, drop `ScreenRecords` for its parser. Its own view
  shows one screen per computer, so this program stays until T3 shows one per thread.
