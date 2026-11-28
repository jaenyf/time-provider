# ITimeProvider

```ts
interface IDisposable {
  dispose(): void;
  [Symbol.dispose](): void;
  readonly isDisposed: boolean;
}

interface IHasAbortSignal {
  readonly signal: AbortSignal;
}

interface ITimeProvider<TDate> extends IDisposable, IHasAbortSignal {
  get clock(): IClock<TDate>;
  get converter(): IConverter<TDate>;
  get scheduler(): IScheduler;
  get timings(): ITimings;
}

interface IUtcOnlyTimeProvider<TDate> extends IDisposable, IHasAbortSignal {
  get clock(): IUtcOnlyClock<TDate>;
  get converter(): IUtcOnlyConverter<TDate>;
  get scheduler(): IScheduler;
  get timings(): ITimings;
}
```

The object returned by `.create()`. All four getters return the _same_
underlying runtime instance, exposed through narrower interfaces — this is
why swapping strategies never changes call sites: whatever depends on
`ITimeProvider<TDate>` only ever sees `clock`, `converter`, `scheduler`, and
`timings`.

`IUtcOnlyTimeProvider` is what you get from a UTC-only plugin (native
`Date`, plain Moment.js) — same shape, but `clock`/`converter` only expose the
UTC-facing methods. See [Mental Model](/guide/mental-model) for why these
are two separate interfaces rather than one with optional members.

- **`dispose()`** — aborts `signal`, cancels every pending timer and disposes
  the composed addons. Calling it again does nothing. `[Symbol.dispose]()` does the same,
  so `using timeProvider = ...create()` disposes it at the end of the scope.
- **`.isDisposed`** — `true` once `dispose()` has run. Scheduling on a disposed
  Time-Provider throws.
- **`.signal`** — an `AbortSignal` aborted on dispose, to tie your own work to
  the Time-Provider's lifetime.

## IDeterministicTimeProvider

```ts
interface IDeterministicTimeProvider<TDate> extends ITimeProvider<TDate> {
  get scheduler(): IDeterministicScheduler;
}

interface IUtcOnlyDeterministicTimeProvider<TDate> extends IUtcOnlyTimeProvider<TDate> {
  get scheduler(): IDeterministicScheduler;
}
```

What `.asFixed()....create()` and `.asSequential()....create()` (from
`@time-provider/core/deterministic`) return. The only difference from
`ITimeProvider`/`IUtcOnlyTimeProvider` is `scheduler`, which also reports
pending timers and drains microtasks on demand. See
[Deterministic timers](/api/scheduler#deterministic-timers) and
[IMicrotasks](/api/microtasks). Both are exported from
`@time-provider/core/deterministic`.

## IManualTimeProvider

```ts
interface IManualTimeProvider<TDate> extends IDeterministicTimeProvider<TDate> {
  get clock(): IManualClock<TDate>;
}

interface IUtcOnlyManualTimeProvider<TDate> extends IUtcOnlyDeterministicTimeProvider<TDate> {
  get clock(): IUtcOnlyManualClock<TDate>;
}
```

What `.asManual()....create()` (from `@time-provider/core/deterministic`)
returns — identical to `IDeterministicTimeProvider`/`IUtcOnlyDeterministicTimeProvider`
except `clock` is additionally `IMovable`, i.e. has `.moveBy()`, `.moveTo()` and `.moveUntil()`. Which of the
two you get follows the plugin, exactly as above: `IManualTimeProvider` from
a timezone-aware plugin, `IUtcOnlyManualTimeProvider` from a UTC-only one.
See [Manual Clock](/guide/manual-clock).

Both are exported from `@time-provider/core/deterministic`, and they are the
entry point for naming anything below them —
`IManualTimeProvider<TDate>["clock"]` and so on. See
[Naming these types](/api/clock#naming-these-types).

Of the clock types referenced above, only `IClock` is exported.
`IUtcOnlyClock`, `IManualClock`, `IUtcOnlyManualClock` and `IMovable` are
documented in [IClock](/api/clock) because they are part of the public API
surface — the shape of what `.create()` hands you — not because you can import
them. [IConverter](/api/converter) notes the same about `ILocalOnlyConverter`.

## Composing with an addon

`.use(addon)` on the builder, before `.create()`, widens the resulting
Time-Provider with the addon's own extra property. An addon that schedules
callbacks widens the `scheduler` facet (e.g. `scheduler.animation` from
`@time-provider/addon-animation-frame`); one that doesn't adds a root
property of its own (e.g. `eta` from `@time-provider/addon-eta`). `clock`,
`converter`, `scheduler` and `timings` are always present regardless of
which addons are composed in. See [Addons](/addons/).
