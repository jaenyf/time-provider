# IScheduler

```ts
/**
 * Describe a duration in terms of its number of days, hours, minutes, seconds and milliseconds.
 */
export interface IDurationSpec {
  milliseconds?: number;
  seconds?: number;
  minutes?: number;
  hours?: number;
  days?: number;
}

interface IScheduledHandle extends IDisposable, IHasAbortSignal {}

interface ITimerOptions {
  /** External cancellation */
  signal?: AbortSignal;
}

interface IScheduler {
  /** The timer primitives below. */
  get timers(): ITimers;
  /** The microtask checkpoint - see [IMicrotasks](/api/microtasks). */
  get microtasks(): IMicrotasks;
}

interface ITimers {
  /** One-shot timer. */
  once(delay: IDurationSpec, callback: () => void, options?: ITimerOptions): IScheduledHandle;

  /** A "promise" variant of the `once` one-shot. */
  wait(delay: IDurationSpec, options?: ITimerOptions): Promise<void>;

  /** Fixed-interval timer. */
  every(delay: IDurationSpec, callback: () => void, options?: ITimerOptions): IScheduledHandle;

  /** Dynamic-interval timer. The callback itself determines the next interval; `false` stops it. */
  recurring(
    callback: () => IDurationSpec | false,
    initialDelay?: IDurationSpec,
    options?: ITimerOptions,
  ): IScheduledHandle;
}
```

On a system runtime these methods use native timers under the hood. The `delay` duration is always clamped to `0`, with
one exception: `every` calls can't repeat faster than once per millisecond. A system one clamps the requested delay to `1` up front, and a
deterministic one accepts `0` — firing immediately, since it is already due
— then re-arms every `1` millisecond, matching what a native interval does
with a delay of `0`.  
_Note: to clear a timer, call `dispose` on the `IScheduledHandle` returned by the corresponding timer method._

`IScheduledHandle` has the same `dispose()`, `[Symbol.dispose]()`,
`isDisposed` and `signal` members as the [Time-Provider](/api/time-provider).
Its `signal` aborts when the timer is cleared, and aborting
`options.signal` clears it. `IDurationSpec` and `IScheduledHandle` are
exported from `@time-provider/core`; `ITimerOptions` is not.

**When each callback actually runs depends on the clock strategy backing
it** — see [Deterministic Timers](/guide/timers) for the full
breakdown:

- System → asynchronously, on real native timers.
- Manual/Sequential → synchronously, in-line, the moment the callback
  becomes due.
- Fixed → never.

```ts
const handle = timeProvider.scheduler.timers.every({ seconds: 1 }, () => tick());
// ...
handle.dispose(); // no-op if already fired/cleared
```

## Deterministic timers

On a fixed, manual or sequential Time-Provider, `scheduler` is an
`IDeterministicScheduler`: `scheduler.timers` also reports what is pending,
and `scheduler.microtasks` is an [`IDeterministicMicrotasks`](/api/microtasks).

```ts
interface IDeterministicScheduler {
  get timers(): IDeterministicTimers;
  get microtasks(): IDeterministicMicrotasks;
}

interface IDeterministicTimers extends ITimers {
  /** Wall time the next timer fires at, or `undefined`. */
  readonly nextDueTime: EpochMilliseconds | undefined;
  /** Wall time the last pending timer fires at, or `undefined`. */
  readonly lastDueTime: EpochMilliseconds | undefined;
  /** Number of pending timers. */
  readonly pendingCount: number;
}
```

Animation frames and idle callbacks are left out. `IDeterministicScheduler`
and `IDeterministicTimers` are exported from `@time-provider/core/deterministic`. See
[Moving the Clock](/guide/moving-the-clock#stepping-through-timers).

## Recurring

`every` repeats on a fixed period; `recurring` repeats on a dynamic period
computed fresh after every run, from `callback`'s own return value:

```ts
let remainingMs = 5 * 60_000;
const handle = timeProvider.scheduler.timers.recurring(
  () => {
    notifyRemaining(remainingMs);
    if (remainingMs <= 0) return false;
    remainingMs -= 1000;
    return { seconds: 1 };
  },
  { seconds: 1 },
);
// ...
handle.dispose(); // no-op if already fired/cleared
```

`initialDelay` (asap() or { milliseconds: 0 } if omitted or negative) is the initial delay to
the very first run. Every run after that is scheduled from `callback`'s own return value.

## What else lives on the scheduler

`scheduler` is where everything that schedules a callback to run later sits,
so the addons that schedule extend this facet rather than the root of the
Time-Provider. Each one hands back the same `IScheduledHandle` the
primitives above do, so one `dispose()` story covers all of them:

- `scheduler.timers` - the primitives above.
- `scheduler.microtasks` - the microtask checkpoint, see [IMicrotasks](/api/microtasks).
- `scheduler.animation` - [Animation Frames](/addons/animation-frame).
- `scheduler.cron` - [Cron Schedules](/addons/cron).
- `scheduler.idle` - [Idle Callbacks](/addons/idle).
