# Open Sky — tutorial

A guided first flight is built into the game. On the main menu, press
**Training**, then **Start training**. One step shows on screen at a time, and
it waits until you do the step. Finish all seven steps and you get 500 credits.

You can also read the steps here and fly them on your own from **Start flight**.

## Controls

| Key | Action |
| --- | --- |
| W / S | Throttle up / down |
| ↓ / ↑ | Nose up / nose down |
| A / D | Bank left / right |
| Q / E | Rudder left / right |
| Z / X | Flaps up / down (0°, 10°, 20°, 30°) |
| G | Landing gear |
| , / . | Trim nose up / nose down |
| Space | Wheel brake (ground only) |
| Shift | Boost |
| R | Reverse thrust (ground only) |
| E | Get out of the aircraft, board your own again, or ride with another pilot |
| F | Reset the aircraft to the runway |
| C | Camera |
| M | Navigation chart |
| Esc | Pause |

On a phone, the same actions are on the touch buttons.

## The seven training steps

1. **Flaps 10°** — press Z. Flaps add lift at low speed.
2. **Full power** — hold W until the throttle reads 80%.
3. **Rotate at 52 kt** — hold ↓ to raise the nose. The wheels leave the runway
   near 55 kt.
4. **Climb to 1,500 ft** — hold the climb, then tap the nose down to hold the
   height.
5. **Turn 60°** — bank with D, watch the heading, then level with A.
6. **Approach** — power under 50% with S, flaps 20° with Z, then descend below
   900 ft.
7. **Touchdown** — line up with a strip and let it settle.

## Landing well

The touchdown is graded in feet per minute of sink:

- under 180 fpm — greased
- under 400 fpm — smooth
- under 630 fpm — firm
- above that — hard, and past about 1,000 fpm the gear fails

One bounce is allowed. A large sideways slide on touchdown scrapes a wingtip.
Press F to reset to the runway and try again.

A crash never sends you back to the runway by itself. The aircraft stops where
it hit, your pilot is thrown clear and the ragdoll tumbles and settles on the
ground. You stay at the wreck, and only **F** puts the aircraft back on the
runway.

## Water

There is no wall at the waterline. If you land short, run off the end of a strip
or fly too low over the sea, you go straight into the water. A gentle arrival is
a splashdown: the aircraft floats, the speed bleeds off fast, and Space brakes.
A floatplane can taxi out and take off again. A fast, banked or nose-down
arrival is a ditching, and the pilot is thrown clear. Press **F** to reset on the
runway.

## Online rooms

Every flight is online. **Servers** on the main menu lists eight public rooms,
ALPHA to HOTEL, each with ten seats. You can also create a private room with a
name and a password, or join one. Only pilots who type the same name and
password join the same room.

Your callsign in the room is set in **Settings**.

The room needs a network that allows a website to open a live connection to a
server. A school or office proxy can block the usual ports. The game therefore
opens four connections, and two of them use the normal web port 443, which a
proxy almost always allows. If the status still says **NO SERVER**, the proxy
blocks all of them: turn the proxy off, or ask the network staff to allow
`wss://demo.tbmq.io` and `wss://public.cloud.shiftr.io`.

## Airports and walking

Every island strip is a small airport: a runway, a taxiway and apron, a
terminal hall, a control tower, hangars, a fuel farm, parked aircraft and a
fence. The same is true of the city airport and the three international
airports.

On the ground, press E to step out of your aircraft. Walk with WASD. Walk to
another pilot's aircraft in your online room and press E to ride in it. Press E
again to step out, but only when that pilot is stopped on the ground.

You can see the other pilots of your room. A pilot on foot shows as a walking
figure with a name tag over the head. When someone rides in your aircraft, you see
them beside you in the cabin, with their name tag, and the room line says
**ABOARD: name**.

## The fleet

**Hangar** on the main menu lists thirteen aircraft. Each one has its own 3D
shape, not only its own paint:

| Aircraft | Shape | Style |
| --- | --- | --- |
| Skyhawk 152 | low-wing trainer | start plane |
| Cub 65 | taildragger | short strips |
| Corsair 400 | high-wing tourer | fast cruiser |
| Barnstormer | biplane | low and slow |
| Aerobat 200 | short-wing aerobatic | rolls and loops |
| Seafarer 180 | floatplane | water landings |
| Sailplane S1 | long-wing glider | no engine |
| Meridian Jet | twin-engine jet | 10 seats |
| Skyliner 340 | airliner | 34 seats |
| Freighter C5 | four-engine cargo | high wing |
| Starfighter X | delta wing | very fast |
| Trijet 900 | three engines | long range |
| Concorde SST | supersonic delta | the top plane |

## Saved progress and cheating

Every saved value carries a signature. If someone opens the browser tools and
edits a saved number, such as credits or owned planes, the game sees the bad
signature. It deletes the edited value, uses the default instead and shows
**EDITED SAVE DATA WAS RESET TO DEFAULTS**.

To start again yourself, open **Settings** and press **Reset progress** twice.
This wipes credits, planes, rank, contracts and settings.

A check inside the page cannot stop every cheat. It does stop the common one:
changing saved numbers in the browser tools.

## During a flight

- The panel under the instruments shows the nearest strip, your distance to it
  and the wind.
- Your contract sits at the top left. Land at the named strip to get paid.
- Press M, or tap the minimap, for the chart of all the strips.
- Press Esc and **Main menu** to stop flying.
