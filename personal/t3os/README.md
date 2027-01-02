# Agents' T3OS screens in T3 Code

On a computer with T3OS every agent gets a screen of its own. This shows it beside the thread, as the panel "Computer" next to Browser and Device. Watching
only: nothing you do in the panel reaches the agent.

```
panel (apps/web/src/personal/AgentScreenPanel.tsx) -> T3's tunnel (/api/preview/tunnel) -> t3os-screen.py on that computer -> the agent's X display
```

T3's own server is unchanged. On the computer with T3OS, as the user that runs T3: `./install.sh`, then `./install.sh status` or `./install.sh remove`.
Needs `ffmpeg` and `python3`. The panel is offered only for computers where the program answers, and only to
a T3 that is paired with that computer: the page that the computer itself serves (port 3773) has no tunnel to use. Test: `python3 t3os-screen.test.py` (needs Xvfb).

- It finds the screen by the agent's session id, which T3 knows as the thread's `nativeThreadRef`. That keeps threads apart for the eye. It is no wall: whoever
  may use T3's tunnel may open a terminal there too, and any program on that computer can reach the port.
- The record format and the panel's place are those of pingdotgg/t3code#54979. If that gets into T3 Code, drop `ScreenRecords` for its parser. Its own view
  shows one screen per computer, so this program stays until T3 shows one per thread.
