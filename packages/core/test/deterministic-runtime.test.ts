import { afterEach, describe, expect, test, vi } from "vite-plus/test";
import { BaseManualRuntime } from "../src/runtimes/deterministic/BaseManualRuntime.ts";
import { BaseSequentialRuntime } from "../src/runtimes/deterministic/BaseSequentialRuntime.ts";
import {
  DEFAULT_MOVE_UNTIL_TIMERS_LIMIT,
  ScheduledHandleKind,
  type IScheduledHandle,
  type ITimeConverter,
} from "../src/types/types.ts";
import { toInstant } from "../src/helpers/branded-types.ts";

const identityConverter: ITimeConverter<number> = {
  convertToTimestamp: (time) => toInstant({ milliseconds: Number(time) }),
  convertToUtcDate: (time) => Number(time),
  convertToLocalDate: (_timezone, time) => Number(time),
};

class FakeManualRuntime extends BaseManualRuntime<number> {
  constructor(initialTime: number, moveUntilTimersLimit = DEFAULT_MOVE_UNTIL_TIMERS_LIMIT) {
    super("Etc/UTC", initialTime, moveUntilTimersLimit, identityConverter);
  }
  protected advanceYears(time: number, years: number): number {
    return time + years * 365 * 24 * 60 * 60 * 1000;
  }
  protected advanceMonths(time: number, months: number): number {
    return time + months * 30 * 24 * 60 * 60 * 1000;
  }
}

class FakeSequentialRuntime extends BaseSequentialRuntime<number> {
  constructor(
    moves: { time: number; as?: "flow" | "sleep" | "snap" }[],
    timePausedFromDepth?: number,
  ) {
    super("Etc/UTC", moves, identityConverter, timePausedFromDepth);
  }
}

describe("BaseManualRuntime delays past the native 32-bit limit", () => {
  /*
    A system runtime has to arm these in chunks, or the host clamps them to 1ms and runs them at
    once - see MAX_NATIVE_DELAY in system-runtime.ts. Virtual time has no such field, so nothing
    here needs chunking; these pin down that the two runtimes agree on when an oversized delay is
    due, which is what makes a deterministic runtime a faithful stand-in for a system one.
  */
  const OVERFLOWING_DELAY = { milliseconds: 2_147_483_648 };

  test("once is due at its own time, not at once", () => {
    const sut = new FakeManualRuntime(0);
    let fired = 0;
    sut.scheduler.timers.once(OVERFLOWING_DELAY, () => {
      ++fired;
    });

    sut.advance({ milliseconds: 1 });
    expect(fired).toEqual(0);
    sut.advance({ milliseconds: 2_147_483_646 });
    expect(fired).toEqual(0);
    sut.advance({ milliseconds: 1 });
    expect(fired).toEqual(1);
  });

  test("every keeps its whole period", () => {
    const sut = new FakeManualRuntime(0);
    let fired = 0;
    sut.scheduler.timers.every(OVERFLOWING_DELAY, () => {
      ++fired;
    });

    sut.advance({ milliseconds: 1 });
    expect(fired).toEqual(0);
    sut.advance({ milliseconds: 2_147_483_647 });
    expect(fired).toEqual(1);
    sut.advance({ milliseconds: 2_147_483_648 });
    expect(fired).toEqual(2);
  });

  test("recurring rearms at its whole delay", () => {
    const sut = new FakeManualRuntime(0);
    let fired = 0;
    sut.scheduler.timers.recurring(() => {
      ++fired;
      return OVERFLOWING_DELAY;
    }, OVERFLOWING_DELAY);

    sut.advance({ milliseconds: 1 });
    expect(fired).toEqual(0);
    sut.advance({ milliseconds: 2_147_483_647 });
    expect(fired).toEqual(1);
    sut.advance({ milliseconds: 2_147_483_648 });
    expect(fired).toEqual(2);
  });
});

describe("BaseManualRuntime scheduling (heap internals)", () => {
  /** A cheap deterministic pseudo-random PRNG (mulberry32) generator to mimic delays induced by real scheduler calls */
  function mulberry32(seed: number): () => number {
    let a = seed;
    return () => {
      a |= 0;
      a = (a + 0x6d2b79f5) | 0;
      let t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  test.each([1, 2, 3, 4, 5])(
    "cancelling scattered timers (seed %i) still fires the rest in chronological order",
    (seed) => {
      const random = mulberry32(seed);
      const count = 40;
      const delays = Array.from({ length: count }, () => 1 + Math.floor(random() * 10000));
      // Distinct delays keep the expected firing order unambiguous (no same-runAt tie-breaking).
      const uniqueDelays = [...new Set(delays)];

      const sut = new FakeManualRuntime(0);
      const fired: number[] = [];
      const handles: IScheduledHandle[] = uniqueDelays.map((delay) =>
        sut.scheduler.timers.once({ milliseconds: delay }, () => fired.push(delay)),
      );

      // Cancel roughly a third of them, scattered across the whole insertion order (and so
      // across the whole heap array, not clustered near the end).
      const cancelledIndices = handles
        .map((_, i) => i)
        .filter((_i) => Math.floor(random() * 3) === 0);
      for (const i of cancelledIndices) {
        handles[i].dispose();
      }

      sut.advance({ milliseconds: 20000 });

      const cancelled = new Set(cancelledIndices.map((i) => uniqueDelays[i]));
      const expected = uniqueDelays
        .filter((delay) => !cancelled.has(delay))
        .toSorted((a, b) => a - b);
      expect(fired).toEqual(expected);
    },
  );

  test("clearing the current root while other entries remain re-seats the heap from a leaf", () => {
    const sut = new FakeManualRuntime(0);
    const fired: string[] = [];
    const root = sut.scheduler.timers.once({ milliseconds: 1 }, () => fired.push("a"));
    sut.scheduler.timers.once({ milliseconds: 100 }, () => fired.push("b"));
    sut.scheduler.timers.once({ milliseconds: 50 }, () => fired.push("c"));

    // "a" is the earliest-due entry (heap root) at the moment it's cleared, with two other
    // entries still pending - unlike clearing a non-root entry, there's no parent to compare
    // the replacement against here.
    root.dispose();

    sut.advance({ milliseconds: 100 });
    expect(fired).toEqual(["c", "b"]);
  });

  test("clearing the root when other entries share its runAt exercises the siftDown tie-break", () => {
    const sut = new FakeManualRuntime(0);
    const fired: number[] = [];
    const makeTimeout = (id: number) =>
      sut.scheduler.timers.once({ milliseconds: 100 }, () => fired.push(id));

    const root = makeTimeout(0);
    const toClear = makeTimeout(1);
    makeTimeout(2);
    makeTimeout(3);
    toClear.dispose();
    makeTimeout(10);
    makeTimeout(11);
    // "0" is still the root (smallest seq among entries sharing runAt 100) when cleared, with
    // several same-runAt siblings left - the resulting re-seat has to compare same-runAt
    // children by seq to find which one moves up.
    root.dispose();

    sut.advance({ milliseconds: 100 });
    expect(fired).toEqual([2, 3, 10, 11]);
  });

  /** Heap: tag@1, 100, tag@2, 200, 300, 400, 10, tag@1000: untagged extremes away from the root. */
  function mixedHeap() {
    const sut = new FakeManualRuntime(0);
    const tagged = (ms: number) =>
      sut.specific("tag", ScheduledHandleKind.timeout, { milliseconds: ms }, () => {});
    const once = (ms: number) => sut.scheduler.timers.once({ milliseconds: ms }, () => {});
    tagged(1);
    once(100);
    tagged(2);
    once(200);
    once(300);
    once(400);
    once(10);
    tagged(1000);
    return sut;
  }

  test("nextDueTime is the earliest untagged timer, even below tagged ones", () => {
    expect(mixedHeap().scheduler.timers.nextDueTime).toBe(10);
  });

  test("lastDueTime is the latest untagged timer, whatever its heap position", () => {
    expect(mixedHeap().scheduler.timers.lastDueTime).toBe(400);
  });

  test("moveUntil counts every timer due at the next time against its limit", () => {
    const sut = new FakeManualRuntime(0, 2);
    let fired = 0;
    for (let i = 0; i < 3; i++) sut.scheduler.timers.once({ milliseconds: 10 }, () => ++fired);
    expect(() => sut.moveUntil("noTimers")).toThrow("Timers still pending after 2 fired");
    expect(fired).toBe(0);
  });

  test("nextDueTime skips a cleared timer still in the heap", () => {
    const sut = new FakeManualRuntime(0);
    const once = (ms: number) => sut.scheduler.timers.once({ milliseconds: ms }, () => {});
    const first = once(10);
    once(20);
    once(30);
    first.dispose();
    expect(sut.scheduler.timers.nextDueTime).toBe(20);
  });

  test("lastDueTime skips a cleared timer still in the heap", () => {
    const sut = new FakeManualRuntime(0);
    const once = (ms: number) => sut.scheduler.timers.once({ milliseconds: ms }, () => {});
    once(10);
    once(20);
    once(30).dispose();
    expect(sut.scheduler.timers.lastDueTime).toBe(20);
  });

  test("pendingCount drops when a timer below the heap root is cleared", () => {
    const sut = new FakeManualRuntime(0);
    sut.scheduler.timers.once({ milliseconds: 10 }, () => {});
    sut.scheduler.timers.once({ milliseconds: 20 }, () => {}).dispose();
    expect(sut.scheduler.timers.pendingCount).toBe(1);
  });

  test("pendingCount is unchanged when a tagged timer fires", () => {
    const sut = new FakeManualRuntime(0);
    sut.specific("tag", ScheduledHandleKind.timeout, { milliseconds: 10 }, () => {});
    sut.scheduler.timers.once({ milliseconds: 20 }, () => {});
    sut.advance({ milliseconds: 10 });
    expect(sut.scheduler.timers.pendingCount).toBe(1);
  });

  describe("an interval re-armed to the due time of two pending timeouts fires after them", () => {
    const run = (timeouts: [string, number][]) => {
      const sut = new FakeManualRuntime(0);
      const fired: string[] = [];
      sut.scheduler.timers.every({ milliseconds: 10 }, () => fired.push(`A@${sut.timestampNow()}`));
      for (const [name, ms] of timeouts)
        sut.scheduler.timers.once({ milliseconds: ms }, () => fired.push(`${name}@${ms}`));
      sut.advance({ milliseconds: 30 });
      return fired;
    };

    test("registered in order", () => {
      expect(
        run([
          ["B", 20],
          ["C", 20],
        ]),
      ).toEqual(["A@10", "B@20", "C@20", "A@20", "A@30"]);
    });

    test("the later one sifted above the earlier one", () => {
      expect(
        run([
          ["P", 30],
          ["B", 20],
          ["C", 20],
        ]),
      ).toEqual(["A@10", "B@20", "C@20", "A@20", "P@30", "A@30"]);
    });

    test("with an earlier timeout registered last", () => {
      expect(
        run([
          ["P", 30],
          ["B", 20],
          ["C", 15],
        ]),
      ).toEqual(["A@10", "C@15", "B@20", "A@20", "P@30", "A@30"]);
    });
  });
});

describe("issue#147", () => {
  describe("BaseManualRuntime advance() with self-rescheduling due entries", () => {
    /*
     * A callback that re-arm itself via another timer programming when it runs.
     * A self-rearming entry's new registration can't cap the whole chain to exactly one fire per advance() call, however large the jump.
     */
    function selfReschedulingChain(
      sut: FakeManualRuntime,
      delay: number,
    ): { fireCount: () => number } {
      let fires = 0;
      function tick() {
        fires++;
        sut.scheduler.timers.once({ milliseconds: delay }, tick);
      }
      sut.scheduler.timers.once({ milliseconds: delay }, tick);
      return { fireCount: () => fires };
    }

    test("fires once per delay across a single large advance(), not once total", () => {
      const sut = new FakeManualRuntime(0);
      const delay = 1000 / 60;
      const chain = selfReschedulingChain(sut, delay);

      sut.advance({ milliseconds: 1000 });

      expect(chain.fireCount()).toBe(60);
    });

    test("gives the same total fire count whether advanced in one jump or several smaller ones", () => {
      const sut = new FakeManualRuntime(0);
      const delay = 1000 / 60;
      const chain = selfReschedulingChain(sut, delay);

      for (let i = 0; i < 5; i++) sut.advance({ milliseconds: 200 });

      expect(chain.fireCount()).toBe(60);
    });

    test("still lands exactly on the requested target when nothing is due", () => {
      const sut = new FakeManualRuntime(0);
      sut.advance({ milliseconds: 1000 });
      expect(sut.timestampNow()).toBe(1000);
    });

    test("a plain every timer call is unaffected (control case)", () => {
      const sut = new FakeManualRuntime(0);
      let fires = 0;
      const delay = 1000 / 60;
      sut.scheduler.timers.every({ milliseconds: delay }, () => fires++);

      sut.advance({ milliseconds: 1000 });

      expect(fires).toBe(60);
    });
  });
});

describe("BaseManualRuntime extreme but finite delays", () => {
  /*
    toDuration() rejects a non-finite delay, which is what used to hang a runtime, but it
    deliberately puts no ceiling on a finite one - see SECURITY.md. So the largest delays
    the type system allows still reach a timer, and have to degrade into "never due" rather
    than into anything worse.
  */
  test("a delay of MAX_VALUE is accepted and simply never comes due", () => {
    const sut = new FakeManualRuntime(0);
    let fired = 0;
    sut.scheduler.timers.once({ milliseconds: Number.MAX_VALUE }, () => ++fired);

    expect(() => sut.advance({ days: 365_000 })).not.toThrow();
    expect(fired).toBe(0);
  });

  test("a finite now plus a finite delay that overflows to infinity never comes due either", () => {
    // Only a clock already sitting near MAX_VALUE can do this, which needs a custom converter,
    // and drainDue breaks on `runAt > now`. Infinity is greater than any finite now, so the
    // timer is simply never due - unlike NaN, which compared false and spun.
    const sut = new FakeManualRuntime(Number.MAX_VALUE);
    let fired = 0;
    sut.scheduler.timers.once({ milliseconds: Number.MAX_VALUE }, () => ++fired);

    expect(() => sut.advance({ milliseconds: 1 })).not.toThrow();
    expect(fired).toBe(0);
  });
});

describe("BaseManualRuntime drainDue exception handling", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  describe("in a Node-like environment (rethrows, matching a real Node timer callback's fatal default)", () => {
    function stubNodeLike(): void {
      vi.stubGlobal("window", undefined);
      vi.stubGlobal("process", { versions: { node: "20.11.0" } });
    }

    test("a throwing once callback rethrows synchronously and stops the rest of that batch", () => {
      stubNodeLike();
      const sut = new FakeManualRuntime(0);
      let otherFired = false;
      const error = new Error("boom");
      sut.scheduler.timers.once({ milliseconds: 10 }, () => {
        throw error;
      });
      sut.scheduler.timers.once({ milliseconds: 20 }, () => (otherFired = true));

      expect(() => sut.advance({ milliseconds: 20 })).toThrow(error);
      expect(otherFired).toBe(false);
    });

    test("a throwing every timer callback rethrows, but is still armed for its next tick since re-arming happens before the callback runs", () => {
      stubNodeLike();
      const sut = new FakeManualRuntime(0);
      let intervalFires = 0;
      let otherFired = false;
      const error = new Error("boom");
      sut.scheduler.timers.every({ milliseconds: 10 }, () => {
        intervalFires++;
        throw error;
      });
      sut.scheduler.timers.once({ milliseconds: 15 }, () => (otherFired = true));

      // Due at 10 within this batch - throws immediately, stopping before the timeout due at 15
      // ever gets a turn.
      expect(() => sut.advance({ milliseconds: 25 })).toThrow(error);
      expect(intervalFires).toBe(1);
      expect(otherFired).toBe(false);
      expect(sut.timestampNow()).toBe(10);

      expect(() => sut.advance({ milliseconds: 15 })).toThrow(error);
      expect(intervalFires).toBe(2);
      expect(otherFired).toBe(true);
    });

    test("a throwing microtask rethrows, and never runs again on a later checkpoint", () => {
      stubNodeLike();
      const sut = new FakeManualRuntime(0);
      const log: string[] = [];
      const error = new Error("boom");
      sut.scheduler.microtasks.queue(() => {
        log.push("throwing");
        throw error;
      });
      sut.scheduler.microtasks.queue(() => log.push("after"));

      // The checkpoint stops where it threw, exactly as a due callback batch does.
      expect(() => sut.scheduler.microtasks.drain()).toThrow(error);
      expect(log).toEqual(["throwing"]);

      // The one that threw already ran, so only what is genuinely still pending resumes.
      expect(() => sut.scheduler.microtasks.drain()).not.toThrow();
      expect(log).toEqual(["throwing", "after"]);
    });

    test("a throwing due callback still leaves its microtask checkpoint owed", () => {
      stubNodeLike();
      const sut = new FakeManualRuntime(0);
      const log: string[] = [];
      const error = new Error("boom");
      sut.scheduler.timers.once({ milliseconds: 10 }, () => {
        sut.scheduler.microtasks.queue(() => log.push("microtask"));
        throw error;
      });

      expect(() => sut.advance({ milliseconds: 10 })).toThrow(error);
      expect(log).toEqual(["microtask"]);
    });

    test("a microtask queued before a move runs before the move's first timer", () => {
      const sut = new FakeManualRuntime(0);
      const log: string[] = [];
      sut.scheduler.timers.once({ milliseconds: 10 }, () => log.push("timer"));
      sut.scheduler.microtasks.queue(() => log.push("microtask"));

      sut.moveBy({ milliseconds: 10 });

      expect(log).toEqual(["microtask", "timer"]);
    });

    test("a microtask that schedules a timer doesn't re-run itself (checkpoint reentrancy)", () => {
      stubNodeLike();
      const sut = new FakeManualRuntime(0);
      let runCount = 0;
      sut.scheduler.microtasks.queue(() => {
        runCount++;
        // Scheduling a timer runs mayRunDueCallbacks, which would restart the checkpoint on the
        // same, not-yet-cleared queue without the reentrancy guard.
        sut.scheduler.timers.once({ milliseconds: 1000 }, () => {});
      });

      sut.scheduler.microtasks.drain();

      expect(runCount).toBe(1);
    });

    test("a microtask that reads the clock doesn't re-run itself (checkpoint reentrancy)", () => {
      stubNodeLike();
      const sut = new FakeManualRuntime(0);
      let runCount = 0;
      sut.scheduler.microtasks.queue(() => {
        runCount++;
        // A sequential/manual clock read also runs mayRunDueCallbacks.
        sut.clock.utcNow();
      });

      sut.scheduler.microtasks.drain();

      expect(runCount).toBe(1);
    });

    test("a microtask queued by a due callback and reading the clock doesn't re-run itself", () => {
      stubNodeLike();
      const sut = new FakeManualRuntime(0);
      let runCount = 0;
      sut.scheduler.timers.once({ milliseconds: 10 }, () => {
        sut.scheduler.microtasks.queue(() => {
          runCount++;
          sut.clock.utcNow();
        });
      });

      sut.advance({ milliseconds: 10 });

      expect(runCount).toBe(1);
    });

    test("a microtask queued during a nested checkpoint attempt still runs, in the same drain", () => {
      stubNodeLike();
      const sut = new FakeManualRuntime(0);
      const log: string[] = [];
      sut.scheduler.microtasks.queue(() => {
        log.push("m1");
        // The nested checkpoint this triggers is a no-op, but m2 must still be picked up by the
        // outer, still-running checkpoint loop.
        sut.scheduler.timers.once({ milliseconds: 1000 }, () => {});
        sut.scheduler.microtasks.queue(() => log.push("m2"));
      });

      sut.scheduler.microtasks.drain();

      expect(log).toEqual(["m1", "m2"]);
    });

    test("a due callback's microtasks run before the next due callback sharing its runAt", () => {
      // Both timers are already due by the time either runs - a single advance() call fires them
      // both from the same drainDue batch, unlike two separate once() calls (each of which gets
      // its own mayRunDueCallbacks turn regardless of how the checkpoint is placed). Only a
      // per-callback checkpoint inside that shared batch gets this order right.
      stubNodeLike();
      const sut = new FakeManualRuntime(0);
      const log: string[] = [];
      sut.scheduler.timers.once({ milliseconds: 5 }, () => {
        log.push("t1");
        sut.scheduler.microtasks.queue(() => log.push("m1"));
      });
      sut.scheduler.timers.once({ milliseconds: 5 }, () => log.push("t2"));

      sut.advance({ milliseconds: 5 });

      expect(log).toEqual(["t1", "m1", "t2"]);
    });

    test("a due callback's microtasks run before the next due callback at a later runAt, within the same advance()", () => {
      // Same point as above, but the two due callbacks land at different runAt values within one
      // advance() walk, rather than sharing a single due time.
      stubNodeLike();
      const sut = new FakeManualRuntime(0);
      const log: string[] = [];
      sut.scheduler.timers.once({ milliseconds: 5 }, () => {
        log.push("t1");
        sut.scheduler.microtasks.queue(() => log.push("m1"));
      });
      sut.scheduler.timers.once({ milliseconds: 10 }, () => log.push("t2"));

      sut.advance({ milliseconds: 15 });

      expect(log).toEqual(["t1", "m1", "t2"]);
    });

    test("advance() drains pending microtasks even when nothing ends up due", () => {
      // advance() reaches drainDueAdvancing directly, bypassing mayRunDueCallbacks - so unlike a
      // once()/every()/recurring() call, it has no pre-checkpoint of its own by default.
      // The drainDue loop only checkpoints as a side effect of a due callback actually
      // running, so with nothing due at all it would never run one without an explicit guard.
      stubNodeLike();
      const sut = new FakeManualRuntime(0);
      let ran = false;
      sut.scheduler.microtasks.queue(() => (ran = true));

      sut.advance({ milliseconds: 100 });

      expect(ran).toBe(true);
    });

    test("a throwing recurring callback rethrows and doesn't re-arm (same as returning false)", () => {
      stubNodeLike();
      const sut = new FakeManualRuntime(0);
      let recurringFires = 0;
      let otherFired = false;
      const error = new Error("boom");
      sut.scheduler.timers.recurring(
        () => {
          recurringFires++;
          throw error;
        },
        { milliseconds: 10 },
      );
      sut.scheduler.timers.once({ milliseconds: 15 }, () => (otherFired = true));

      expect(() => sut.advance({ milliseconds: 25 })).toThrow(error);
      expect(recurringFires).toBe(1);
      expect(otherFired).toBe(false);
      expect(sut.timestampNow()).toBe(10);

      expect(() => sut.advance({ milliseconds: 15 })).not.toThrow();
      expect(recurringFires).toBe(1);
      expect(otherFired).toBe(true);
    });
  });

  describe("in a browser-like environment (logs via console.error and keeps going, matching a browser's non-fatal default)", () => {
    function stubBrowserLike(): void {
      vi.stubGlobal("window", {});
      vi.stubGlobal("process", undefined);
    }

    test("a throwing once callback doesn't block another due timeout in the same batch", () => {
      stubBrowserLike();
      const consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      const sut = new FakeManualRuntime(0);
      let otherFired = false;
      const error = new Error("boom");
      sut.scheduler.timers.once({ milliseconds: 10 }, () => {
        throw error;
      });
      sut.scheduler.timers.once({ milliseconds: 20 }, () => (otherFired = true));

      expect(() => sut.advance({ milliseconds: 20 })).not.toThrow();
      expect(otherFired).toBe(true);
      expect(consoleErrorSpy).toHaveBeenCalledTimes(1);
      expect(consoleErrorSpy).toHaveBeenCalledWith(error);
    });

    test("a throwing microtask is logged and doesn't block the rest of the checkpoint", () => {
      stubBrowserLike();
      const consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      const sut = new FakeManualRuntime(0);
      const log: string[] = [];
      const error = new Error("boom");
      sut.scheduler.microtasks.queue(() => {
        throw error;
      });
      sut.scheduler.microtasks.queue(() => log.push("after"));

      expect(() => sut.scheduler.microtasks.drain()).not.toThrow();
      expect(log).toEqual(["after"]);
      expect(consoleErrorSpy).toHaveBeenCalledTimes(1);
      expect(consoleErrorSpy).toHaveBeenCalledWith(error);
    });

    test("a throwing every timer callback still re-arms for its next tick, and doesn't block others", () => {
      stubBrowserLike();
      const consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      const sut = new FakeManualRuntime(0);
      let intervalFires = 0;
      let otherFired = false;
      const error = new Error("boom");
      sut.scheduler.timers.every({ milliseconds: 10 }, () => {
        intervalFires++;
        throw error;
      });
      sut.scheduler.timers.once({ milliseconds: 15 }, () => (otherFired = true));

      // Due at both 10 and 20 within the advance() below - throws twice, logged each time, and
      // the whole batch (including the unrelated timeout due at 15) still runs to completion.
      expect(() => sut.advance({ milliseconds: 25 })).not.toThrow();
      expect(intervalFires).toBe(2);
      expect(otherFired).toBe(true);
      expect(consoleErrorSpy).toHaveBeenCalledTimes(2);
      expect(consoleErrorSpy).toHaveBeenNthCalledWith(1, error);
      expect(consoleErrorSpy).toHaveBeenNthCalledWith(2, error);
    });

    test("a throwing recurring callback doesn't re-arm (same as returning false), and doesn't block others", () => {
      stubBrowserLike();
      const consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      const sut = new FakeManualRuntime(0);
      let recurringFires = 0;
      let otherFired = false;
      const error = new Error("boom");
      sut.scheduler.timers.recurring(
        () => {
          recurringFires++;
          throw error;
        },
        { milliseconds: 10 },
      );
      sut.scheduler.timers.once({ milliseconds: 15 }, () => (otherFired = true));

      expect(() => sut.advance({ milliseconds: 25 })).not.toThrow();
      expect(recurringFires).toBe(1); // never re-armed after throwing once
      expect(otherFired).toBe(true);
      expect(consoleErrorSpy).toHaveBeenCalledTimes(1);
      expect(consoleErrorSpy).toHaveBeenCalledWith(error);
    });
  });

  describe("clearTimer", () => {
    test("does not throw when trying to clear a undefined native handle value", () => {
      expect(() => {
        const sut = new FakeManualRuntime(0);
        //@ts-ignore : wrong cast
        sut.clearTimer({ nativeHandle: undefined } as TimerHandle<unknown, unknown>);
      }).not.toThrow();
    });
  });
});

describe("BaseManualRuntime timer handle signal/dispose", () => {
  test("signal is not aborted by default", () => {
    const sut = new FakeManualRuntime(0);
    const handle = sut.scheduler.timers.once({ milliseconds: 100 }, () => {});
    expect(handle.signal.aborted).toBe(false);
  });

  test("signal is already aborted for a handle disposed before signal was ever accessed", () => {
    const sut = new FakeManualRuntime(0);
    const handle = sut.scheduler.timers.once({ milliseconds: 100 }, () => {});
    handle.dispose();
    expect(handle.signal.aborted).toBe(true);
  });

  test("accessing signal a second time returns the same signal instead of recreating it", () => {
    const sut = new FakeManualRuntime(0);
    const handle = sut.scheduler.timers.once({ milliseconds: 100 }, () => {});
    expect(handle.signal).toBe(handle.signal);
  });

  test("dispatching abort on a lazily-created signal disposes the handle", () => {
    const sut = new FakeManualRuntime(0);
    const handle = sut.scheduler.timers.once({ milliseconds: 100 }, () => {});
    handle.signal.dispatchEvent(new Event("abort"));
    expect(handle.isDisposed).toBe(true);
  });

  test("disposing a handle after its signal was accessed still disposes it, and leaves other live handles reachable", () => {
    // Regression test: dispose() aborting this handle's own AbortController re-enters dispose()
    // synchronously through the "abort" listener signal wires up. If dispose() didn't guard against
    // that reentrant call, the second (redundant) retire could orphan other live entries from
    // runtime.dispose()'s sweep.
    const sut = new FakeManualRuntime(0);
    const a = sut.scheduler.timers.once({ milliseconds: 100 }, () => {});
    const b = sut.scheduler.timers.once({ milliseconds: 200 }, () => {});
    const lazyLoad = a.signal; // trigger the lazy load
    a.dispose();
    expect(lazyLoad).not.toBe(undefined);
    expect(a.isDisposed).toBe(true);

    sut.dispose();
    expect(b.isDisposed).toBe(true);
  });

  test("disposing the runtime from inside a timer callback disposes the timer running it", () => {
    // The entry running its callback is the only one that has left the due heap without being
    // disposed, so the runtime's sweep reaches it through the running entries rather than the
    // heap array. Asserted from inside the callback: a one-shot disposes itself on the way out
    // regardless, which would hide the difference.
    const sut = new FakeManualRuntime(0);
    let disposedInsideCallback: boolean | undefined;
    const handle = sut.scheduler.timers.once({ milliseconds: 100 }, () => {
      sut.dispose();
      disposedInsideCallback = handle.isDisposed;
    });

    sut.clock.advance({ milliseconds: 100 });

    expect(disposedInsideCallback).toBe(true);
  });

  test("disposing the runtime from inside a recurring callback stops it rescheduling itself", () => {
    // A recurring entry is reinserted after its callback returns unless it was cancelled in the
    // meantime - so if the sweep misses the entry mid-callback, it comes back as a zombie on a
    // runtime that is already disposed.
    const sut = new FakeManualRuntime(0);
    let ticks = 0;
    sut.scheduler.timers.recurring(
      () => {
        ticks++;
        sut.dispose();
        return { milliseconds: 100 };
      },
      { milliseconds: 100 },
    );

    sut.clock.advance({ milliseconds: 1000 });

    expect(ticks).toBe(1);
    expect(sut.scheduler.timers.pendingCount).toBe(0);
  });

  test("disposing the runtime from a nested drain stops the outer recurring callback too", () => {
    const sut = new FakeManualRuntime(0);
    let ticks = 0;
    sut.scheduler.timers.recurring(
      () => {
        ticks++;
        sut.scheduler.timers.once({ milliseconds: 10 }, () => sut.dispose());
        sut.clock.advance({ milliseconds: 10 });
        return { milliseconds: 100 };
      },
      { milliseconds: 100 },
    );

    sut.clock.advance({ milliseconds: 1000 });

    expect(ticks).toBe(1);
    expect(sut.scheduler.timers.pendingCount).toBe(0);
  });
});

describe("BaseManualRuntime tagged timers", () => {
  test("register() does not run the callback in-line", () => {
    const sut = new FakeManualRuntime(0);
    let called = false;
    sut.specific("tag", ScheduledHandleKind.timeout, { milliseconds: 1000 }, () => (called = true));
    expect(called).toBe(false);
  });

  test("register() clamps a negative delay to 0, same as once() - already due, so it fires in-line", () => {
    const sut = new FakeManualRuntime(0);
    let called = false;
    sut.specific("tag", ScheduledHandleKind.timeout, { milliseconds: -100 }, () => (called = true));
    expect(called).toBe(true);
  });

  test("take() removes and returns the callback, oldest first", () => {
    const sut = new FakeManualRuntime(0);
    const order: number[] = [];
    sut.specific("tag", ScheduledHandleKind.timeout, { milliseconds: 1000 }, () => order.push(1));
    sut.specific("tag", ScheduledHandleKind.timeout, { milliseconds: 1000 }, () => order.push(2));
    sut.specific("tag", ScheduledHandleKind.timeout, { milliseconds: 1000 }, () => order.push(3));

    const callbacks = sut.takeOutSpecificCallbacks("tag", Number.POSITIVE_INFINITY);
    for (const callback of callbacks) callback();

    expect(order).toEqual([1, 2, 3]);
  });

  test("take() honors maxCount, leaving the remainder for a later take", () => {
    const sut = new FakeManualRuntime(0);
    const order: number[] = [];
    sut.specific("tag", ScheduledHandleKind.timeout, { milliseconds: 1000 }, () => order.push(1));
    sut.specific("tag", ScheduledHandleKind.timeout, { milliseconds: 1000 }, () => order.push(2));
    sut.specific("tag", ScheduledHandleKind.timeout, { milliseconds: 1000 }, () => order.push(3));

    for (const callback of sut.takeOutSpecificCallbacks("tag", 2)) callback();
    expect(order).toEqual([1, 2]);

    for (const callback of sut.takeOutSpecificCallbacks("tag", Number.POSITIVE_INFINITY))
      callback();
    expect(order).toEqual([1, 2, 3]);
  });

  test("take() with nothing registered under the tag returns an empty array", () => {
    const sut = new FakeManualRuntime(0);
    expect(sut.takeOutSpecificCallbacks("never-registered", 10)).toEqual([]);
  });

  test("take() from a tag that's been fully drained already returns an empty array", () => {
    const sut = new FakeManualRuntime(0);
    sut.specific("tag", ScheduledHandleKind.timeout, { milliseconds: 1000 }, () => {});
    sut.takeOutSpecificCallbacks("tag", Number.POSITIVE_INFINITY);
    expect(sut.takeOutSpecificCallbacks("tag", Number.POSITIVE_INFINITY)).toEqual([]);
  });

  test("different tags are fully isolated from each other", () => {
    const sut = new FakeManualRuntime(0);
    let aCalled = false;
    let bCalled = false;
    sut.specific("a", ScheduledHandleKind.timeout, { milliseconds: 1000 }, () => (aCalled = true));
    sut.specific("b", ScheduledHandleKind.timeout, { milliseconds: 1000 }, () => (bCalled = true));

    for (const callback of sut.takeOutSpecificCallbacks("a", Number.POSITIVE_INFINITY)) callback();

    expect(aCalled).toBe(true);
    expect(bCalled).toBe(false);
    expect(sut.takeOutSpecificCallbacks("b", Number.POSITIVE_INFINITY)).toHaveLength(1);
  });

  test("disposing the returned handle removes it from the heap and from its tag's list", () => {
    const sut = new FakeManualRuntime(0);
    let called = false;
    const handle = sut.specific(
      "tag",
      ScheduledHandleKind.timeout,
      { milliseconds: 1000 },
      () => (called = true),
    );
    handle.dispose();

    const callbacks = sut.takeOutSpecificCallbacks("tag", Number.POSITIVE_INFINITY);

    expect(callbacks).toEqual([]);
    expect(called).toBe(false);
  });

  test("disposing a middle entry directly still lets take() retrieve the rest, in order", () => {
    const sut = new FakeManualRuntime(0);
    const order: number[] = [];
    sut.specific("tag", ScheduledHandleKind.timeout, { milliseconds: 1000 }, () => order.push(1));
    const middle = sut.specific("tag", ScheduledHandleKind.timeout, { milliseconds: 1000 }, () =>
      order.push(2),
    );
    sut.specific("tag", ScheduledHandleKind.timeout, { milliseconds: 1000 }, () => order.push(3));

    middle.dispose();
    for (const callback of sut.takeOutSpecificCallbacks("tag", Number.POSITIVE_INFINITY))
      callback();

    expect(order).toEqual([1, 3]);
  });

  test("disposing the tail entry directly still lets take() retrieve the rest, in order", () => {
    const sut = new FakeManualRuntime(0);
    const order: number[] = [];
    sut.specific("tag", ScheduledHandleKind.timeout, { milliseconds: 1000 }, () => order.push(1));
    const tail = sut.specific("tag", ScheduledHandleKind.timeout, { milliseconds: 1000 }, () =>
      order.push(2),
    );

    tail.dispose();
    for (const callback of sut.takeOutSpecificCallbacks("tag", Number.POSITIVE_INFINITY))
      callback();

    expect(order).toEqual([1]);
  });

  test("disposing a handle after it's been taken is a safe no-op", () => {
    const sut = new FakeManualRuntime(0);
    const handle = sut.specific(
      "tag",
      ScheduledHandleKind.timeout,
      { milliseconds: 1000 },
      () => {},
    );
    sut.takeOutSpecificCallbacks("tag", Number.POSITIVE_INFINITY);
    expect(() => handle.dispose()).not.toThrow();
    expect(handle.isDisposed).toBe(true);
  });

  test("a tagged entry coexists with plain once()/every() entries in the shared heap", () => {
    const sut = new FakeManualRuntime(0);
    const order: string[] = [];
    sut.specific("tag", ScheduledHandleKind.timeout, { milliseconds: 100000 }, () =>
      order.push("tagged"),
    );
    sut.scheduler.timers.once({ milliseconds: 10 }, () => order.push("timeout"));

    sut.advance({ milliseconds: 20 });

    // The tagged entry is due impossibly far in the future, so advancing past the unrelated
    // timeout must not disturb it.
    expect(order).toEqual(["timeout"]);
    expect(sut.takeOutSpecificCallbacks("tag", Number.POSITIVE_INFINITY)).toHaveLength(1);
  });

  test("a tagged entry that becomes naturally due fires through the normal heap, and can't be taken again", () => {
    const sut = new FakeManualRuntime(0);
    const order: string[] = [];
    sut.specific("tag", ScheduledHandleKind.timeout, { milliseconds: 10 }, () =>
      order.push("fired"),
    );

    sut.advance({ milliseconds: 10 });

    expect(order).toEqual(["fired"]);
    expect(sut.takeOutSpecificCallbacks("tag", Number.POSITIVE_INFINITY)).toEqual([]);
  });

  test("disposing the runtime disposes still-pending tagged entries too", () => {
    const sut = new FakeManualRuntime(0);
    const handle = sut.specific(
      "tag",
      ScheduledHandleKind.timeout,
      { milliseconds: 1000 },
      () => {},
    );
    sut.dispose();
    expect(handle.isDisposed).toBe(true);
  });

  describe("lazy deletion (take() tombstones instead of removing immediately)", () => {
    test("taking under the compaction threshold still leaves the remainder correctly ordered", () => {
      const sut = new FakeManualRuntime(0);
      const order: number[] = [];
      for (let i = 1; i <= 10; i++) {
        sut.specific("tag", ScheduledHandleKind.timeout, { milliseconds: 1000 }, () =>
          order.push(i),
        );
      }

      // 2 of 10 taken (20%) stays under the 50% compaction threshold - the taken two are
      // tombstones, not physically removed, when the rest are taken next.
      for (const callback of sut.takeOutSpecificCallbacks("tag", 2)) callback();
      expect(order).toEqual([1, 2]);

      for (const callback of sut.takeOutSpecificCallbacks("tag", Number.POSITIVE_INFINITY))
        callback();
      expect(order).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    });

    test("crossing the compaction threshold still behaves correctly for everything registered afterward", () => {
      const sut = new FakeManualRuntime(0);
      const firstRound: number[] = [];
      for (let i = 1; i <= 10; i++) {
        sut.specific("tag", ScheduledHandleKind.timeout, { milliseconds: 1000 }, () =>
          firstRound.push(i),
        );
      }
      // Taking all 10 of 10 (100%) crosses the 50% threshold, triggering a compaction that
      // rebuilds the heap array and every survivor's heapIndex from scratch.
      for (const callback of sut.takeOutSpecificCallbacks("tag", Number.POSITIVE_INFINITY))
        callback();
      expect(firstRound).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);

      const secondRound: number[] = [];
      for (let i = 1; i <= 5; i++) {
        sut.specific("tag", ScheduledHandleKind.timeout, { milliseconds: 1000 }, () =>
          secondRound.push(i),
        );
      }
      for (const callback of sut.takeOutSpecificCallbacks("tag", Number.POSITIVE_INFINITY))
        callback();
      expect(secondRound).toEqual([1, 2, 3, 4, 5]);
    });

    test("compaction that leaves survivors still fires them in the right order afterward", () => {
      const sut = new FakeManualRuntime(0);
      const order: string[] = [];
      // 6 tagged entries taken out of 10 total (60%) crosses the 50% threshold, triggering a
      // compaction that leaves the 4 untouched regular entries as survivors to re-heapify.
      for (let i = 0; i < 6; i++) {
        sut.specific("tag", ScheduledHandleKind.timeout, { milliseconds: 1000 }, () =>
          order.push(`tagged${i}`),
        );
      }
      sut.scheduler.timers.once({ milliseconds: 30 }, () => order.push("d"));
      sut.scheduler.timers.once({ milliseconds: 10 }, () => order.push("a"));
      sut.scheduler.timers.once({ milliseconds: 20 }, () => order.push("c"));
      sut.scheduler.timers.once({ milliseconds: 15 }, () => order.push("b"));

      for (const callback of sut.takeOutSpecificCallbacks("tag", Number.POSITIVE_INFINITY))
        callback();
      expect(order).toEqual(["tagged0", "tagged1", "tagged2", "tagged3", "tagged4", "tagged5"]);

      sut.advance({ milliseconds: 30 });
      expect(order.slice(6)).toEqual(["a", "b", "c", "d"]);
    });

    test("compaction re-heapifies survivors that were below the taken entries", () => {
      const sut = new FakeManualRuntime(0);
      const order: string[] = [];
      // The tagged entries are due first, so they fill the top of the heap: once taken, the
      // survivors left in array order ([40, 10, 30, 20]) are not a heap until rebuilt.
      for (let i = 1; i <= 6; i++) {
        sut.specific("tag", ScheduledHandleKind.timeout, { milliseconds: i }, () => {});
      }
      for (const delay of [40, 10, 30, 20]) {
        sut.scheduler.timers.once({ milliseconds: delay }, () => order.push(`${delay}`));
      }

      sut.takeOutSpecificCallbacks("tag", Number.POSITIVE_INFINITY);
      sut.advance({ milliseconds: 40 });
      expect(order).toEqual(["10", "20", "30", "40"]);
    });

    test("repeated register/take cycles across many compactions stay correct", () => {
      const sut = new FakeManualRuntime(0);
      for (let round = 0; round < 20; round++) {
        const order: number[] = [];
        for (let i = 1; i <= 100; i++) {
          sut.specific("tag", ScheduledHandleKind.timeout, { milliseconds: 1000 }, () =>
            order.push(i),
          );
        }
        for (const callback of sut.takeOutSpecificCallbacks("tag", Number.POSITIVE_INFINITY))
          callback();
        expect(order).toEqual(Array.from({ length: 100 }, (_, i) => i + 1));
      }
    });

    test("a tombstone reached naturally via advance() doesn't fire, and doesn't block entries sharing its due time", () => {
      const sut = new FakeManualRuntime(0);
      const order: string[] = [];
      // Six total entries keeps the one tombstone below the 50% compaction threshold, so it
      // stays a physical tombstone in the heap - registered first, so it's the heap root - when
      // advance() reaches it, exercising drainDue's isDisposed skip rather than compaction.
      sut.specific("tag", ScheduledHandleKind.timeout, { milliseconds: 10 }, () => order.push("a"));
      sut.scheduler.timers.once({ milliseconds: 10 }, () => order.push("b"));
      sut.scheduler.timers.once({ milliseconds: 10 }, () => order.push("c"));
      sut.scheduler.timers.once({ milliseconds: 20 }, () => order.push("d"));
      sut.scheduler.timers.once({ milliseconds: 20 }, () => order.push("e"));
      sut.scheduler.timers.once({ milliseconds: 20 }, () => order.push("f"));

      const [aCallback] = sut.takeOutSpecificCallbacks("tag", 1);
      aCallback!();
      expect(order).toEqual(["a"]);

      sut.advance({ milliseconds: 10 });
      expect(order).toEqual(["a", "b", "c"]);

      sut.advance({ milliseconds: 10 });
      expect(order).toEqual(["a", "b", "c", "d", "e", "f"]);
    });

    test("disposing a regular once() timer before it's due leaves it tombstoned, not firing, without disturbing siblings sharing its due time", () => {
      const sut = new FakeManualRuntime(0);
      const order: string[] = [];
      // Six total entries keeps the disposed one below the 50% compaction threshold, so it stays
      // a physical tombstone - registered first, so it's the heap root - when advance() reaches
      // it, exercising drainDue's TIMEOUT isDisposed skip for a plain (non-tagged) once().
      const toCancel = sut.scheduler.timers.once({ milliseconds: 10 }, () => order.push("a"));
      sut.scheduler.timers.once({ milliseconds: 10 }, () => order.push("b"));
      sut.scheduler.timers.once({ milliseconds: 10 }, () => order.push("c"));
      sut.scheduler.timers.once({ milliseconds: 20 }, () => order.push("d"));
      sut.scheduler.timers.once({ milliseconds: 20 }, () => order.push("e"));
      sut.scheduler.timers.once({ milliseconds: 20 }, () => order.push("f"));

      toCancel.dispose();
      sut.advance({ milliseconds: 20 });

      expect(order).toEqual(["b", "c", "d", "e", "f"]);
    });

    test("disposing a regular every() interval before its first tick stops it for good, without disturbing siblings", () => {
      const sut = new FakeManualRuntime(0);
      const order: string[] = [];
      const toCancel = sut.scheduler.timers.every({ milliseconds: 10 }, () => order.push("a"));
      sut.scheduler.timers.once({ milliseconds: 10 }, () => order.push("b"));
      sut.scheduler.timers.once({ milliseconds: 10 }, () => order.push("c"));
      sut.scheduler.timers.once({ milliseconds: 20 }, () => order.push("d"));
      sut.scheduler.timers.once({ milliseconds: 20 }, () => order.push("e"));
      sut.scheduler.timers.once({ milliseconds: 20 }, () => order.push("f"));

      toCancel.dispose();
      // Advancing well past several would-be ticks confirms the interval doesn't just skip once -
      // it's popped out entirely (see drainDue's INTERVAL case), never rescheduled as a zombie.
      sut.advance({ milliseconds: 100 });

      expect(order).toEqual(["b", "c", "d", "e", "f"]);
    });

    test("disposing a regular every() interval that ends up the only pending entry pops it out cleanly", () => {
      const sut = new FakeManualRuntime(0);
      let fireCount = 0;
      // Registered alongside enough siblings that disposing it alone doesn't immediately cross
      // the 50% compaction threshold, so it stays a tombstone - the siblings fire and leave the
      // heap first (all due earlier), so by the time drainDue reaches this interval's own due
      // time it's the sole remaining entry, exercising the lastIndex === 0 pop branch.
      const handle = sut.scheduler.timers.every({ milliseconds: 100 }, () => fireCount++);
      for (let i = 0; i < 5; i++) sut.scheduler.timers.once({ milliseconds: 10 + i }, () => {});
      handle.dispose();

      sut.advance({ milliseconds: 100 });

      expect(fireCount).toBe(0);
    });

    test("disposing a regular recurring() registration before its first tick stops it for good, without disturbing siblings", () => {
      const sut = new FakeManualRuntime(0);
      const order: string[] = [];
      const toCancel = sut.scheduler.timers.recurring(
        () => {
          order.push("a");
          return { milliseconds: 10 };
        },
        { milliseconds: 10 },
      );
      sut.scheduler.timers.once({ milliseconds: 10 }, () => order.push("b"));
      sut.scheduler.timers.once({ milliseconds: 10 }, () => order.push("c"));
      sut.scheduler.timers.once({ milliseconds: 20 }, () => order.push("d"));
      sut.scheduler.timers.once({ milliseconds: 20 }, () => order.push("e"));
      sut.scheduler.timers.once({ milliseconds: 20 }, () => order.push("f"));

      toCancel.dispose();
      sut.advance({ milliseconds: 100 });

      expect(order).toEqual(["b", "c", "d", "e", "f"]);
    });
  });
});

describe("BaseManualRuntime microtasks and dispose", () => {
  test("disposing the runtime discards still-queued microtasks", () => {
    const sut = new FakeManualRuntime(0);
    let called = false;
    sut.scheduler.microtasks.queue(() => (called = true));

    sut.dispose();
    sut.scheduler.microtasks.drain();

    expect(called).toBe(false);
  });

  test("a microtask that disposes its own runtime doesn't crash the still-running checkpoint", () => {
    const sut = new FakeManualRuntime(0);
    const log: string[] = [];
    sut.scheduler.microtasks.queue(() => {
      log.push("m1");
      sut.dispose();
    });
    sut.scheduler.microtasks.queue(() => log.push("m2"));

    expect(() => sut.scheduler.microtasks.drain()).not.toThrow();
    // m1 disposed the runtime mid-checkpoint, clearing the queue before m2 got its turn.
    expect(log).toEqual(["m1"]);
  });
});

describe("BaseManualRuntime recurring and ordering", () => {
  test("a recurring timer that returns false leaves its handle disposed", () => {
    const sut = new FakeManualRuntime(0);
    const handle = sut.scheduler.timers.recurring(() => false, { milliseconds: 10 });
    sut.advance({ milliseconds: 10 });
    expect(handle.isDisposed).toBe(true);
  });

  test("clearTimer cancels the timer", () => {
    const sut = new FakeManualRuntime(0);
    let fired = false;
    const handle = sut.scheduler.timers.once({ milliseconds: 10 }, () => (fired = true));
    sut.clearTimer(handle);
    sut.advance({ milliseconds: 10 });
    expect(fired).toBe(false);
    expect(handle.isDisposed).toBe(true);
  });

  test("queue() on a disposed runtime throws", () => {
    const sut = new FakeManualRuntime(0);
    sut.dispose();
    expect(() => sut.queue(() => {})).toThrow("Invalid operation on a disposed runtime");
  });

  test("clearing another runtime's handle leaves that handle's schedule alone", () => {
    const sut = new FakeManualRuntime(0);
    const other = new FakeManualRuntime(0);
    let runs = 0;
    const handle = other.scheduler.timers.recurring(
      () => {
        ++runs;
        return { milliseconds: 10 };
      },
      { milliseconds: 10 },
    );
    sut.clearTimer(handle);
    other.advance({ milliseconds: 20 });
    expect(runs).toBe(2);
  });

  test("a recurring timer re-armed to a due time fires before a timer registered after it for that time", () => {
    const sut = new FakeManualRuntime(0);
    const order: string[] = [];
    sut.scheduler.timers.recurring(
      () => {
        order.push("recurring");
        return order.length < 2 ? { milliseconds: 10 } : false;
      },
      { milliseconds: 10 },
    );
    sut.advance({ milliseconds: 10 });
    sut.scheduler.timers.once({ milliseconds: 10 }, () => order.push("once"));
    sut.advance({ milliseconds: 10 });
    expect(order).toEqual(["recurring", "recurring", "once"]);
  });

  test("an interval with a negative period is clamped to 0, so it fires once when armed", () => {
    const sut = new FakeManualRuntime(0);
    let runs = 0;
    sut.scheduler.timers.every({ milliseconds: -5 }, () => ++runs);
    expect(runs).toBe(1);
  });

  test("specific() on a disposed runtime throws", () => {
    const sut = new FakeManualRuntime(0);
    sut.dispose();
    expect(() =>
      sut.specific("tag", ScheduledHandleKind.timeout, { milliseconds: 0 }, () => {}),
    ).toThrow("Invalid operation on a disposed runtime");
  });

  test("specific() called from a firing timer clamps a negative delay, keeping registration order", () => {
    const sut = new FakeManualRuntime(0);
    const order: string[] = [];
    const register = (name: string, ms: number) =>
      sut.specific("tag", ScheduledHandleKind.timeout, { milliseconds: ms }, () =>
        order.push(name),
      );
    sut.scheduler.timers.once({ milliseconds: 10 }, () => {
      register("zero", 0);
      register("negative", -5);
    });
    sut.advance({ milliseconds: 10 });
    expect(order).toEqual(["zero", "negative"]);
  });

  test("a tagged interval keeps its period", () => {
    const sut = new FakeManualRuntime(0);
    let runs = 0;
    sut.specific("tag", ScheduledHandleKind.interval, { milliseconds: 10 }, () => ++runs, 10);
    sut.advance({ milliseconds: 25 });
    expect(runs).toBe(2);
  });

  test("disposing the middle, then the tail, of a tag's entries leaves only the head", () => {
    const sut = new FakeManualRuntime(0);
    const [head, middle, tail] = ["head", "middle", "tail"].map((name) =>
      sut.specific("tag", ScheduledHandleKind.timeout, { milliseconds: 10 }, () => name),
    );
    middle!.dispose();
    tail!.dispose();
    expect(sut.countSpecific("tag")).toBe(1);
    expect(head!.isDisposed).toBe(false);
  });

  test("a tag's entry added after its tail was disposed is still counted", () => {
    const sut = new FakeManualRuntime(0);
    const register = () =>
      sut.specific("tag", ScheduledHandleKind.timeout, { milliseconds: 10 }, () => {});
    register();
    register();
    register().dispose();
    register();
    expect(sut.countSpecific("tag")).toBe(3);
  });

  test("moveUntil rejects invalid move options", () => {
    const sut = new FakeManualRuntime(0);
    sut.scheduler.timers.once({ milliseconds: 10 }, () => {});
    expect(() => sut.moveUntil("noTimers", { as: "bogus" as "flow" })).toThrow(
      "Invalid move options",
    );
  });

  test("moveUntil counts due timers against its limit after a paused snap", () => {
    const sut = new FakeManualRuntime(0, 1);
    const fired: number[] = [];
    sut.moveBy({ milliseconds: 1000 }, { as: "snap" });
    sut.scheduler.timers.once({ milliseconds: 10 }, () => fired.push(10));
    sut.scheduler.timers.once({ milliseconds: 20 }, () => fired.push(20));
    expect(() => sut.moveUntil("noTimers")).toThrow("Timers still pending after 1 fired");
    expect(fired).toEqual([10]);
  });
});

describe("BaseSequentialRuntime moves", () => {
  test("accepts a backward move given as a snap", () => {
    expect(
      () => new FakeSequentialRuntime([{ time: 200 }, { time: 100, as: "snap" }]),
    ).not.toThrow();
  });

  test("accepts a flow to the same time as the previous move", () => {
    expect(
      () => new FakeSequentialRuntime([{ time: 100 }, { time: 100, as: "flow" }]),
    ).not.toThrow();
  });

  test.each(["localNow", "utcNow"] as const)(
    "a %s() read that doesn't move the clock still runs queued microtasks",
    (read) => {
      const sut = new FakeSequentialRuntime([{ time: 100 }]);
      let ran = false;
      sut.scheduler.microtasks.queue(() => (ran = true));
      sut.clock[read]();
      expect(ran).toBe(true);
    },
  );
});

describe("BaseManualRuntime timers scheduled from a firing timer", () => {
  // About 3x the depth at which these overflowed the default Node stack.
  const ZERO_DELAY_CHAIN_LENGTH = 5000;
  const RESCHEDULING_TIMERS = 7500;

  test("a chain of 0ms timers, each scheduling the next, doesn't overflow the stack", () => {
    const sut = new FakeManualRuntime(0);
    let fires = 0;
    const next = () => {
      if (++fires < ZERO_DELAY_CHAIN_LENGTH) sut.scheduler.timers.once({ milliseconds: 0 }, next);
    };

    sut.scheduler.timers.once({ milliseconds: 0 }, next);
    sut.advance({ milliseconds: 0 });

    expect(fires).toBe(ZERO_DELAY_CHAIN_LENGTH);
  });

  test("many 1ms timers rescheduling themselves within one move don't overflow the stack", () => {
    const sut = new FakeManualRuntime(0);
    let fires = 0;
    for (let i = 0; i < RESCHEDULING_TIMERS; i++) {
      let left = 2;
      const tick = () => {
        fires++;
        if (--left > 0) sut.scheduler.timers.once({ milliseconds: 1 }, tick);
      };
      sut.scheduler.timers.once({ milliseconds: 1 }, tick);
    }

    sut.moveBy({ milliseconds: 2 });

    expect(fires).toBe(RESCHEDULING_TIMERS * 2);
  });

  test("a timer due on insert fires after the callback that scheduled it returns", () => {
    const sut = new FakeManualRuntime(0);
    const order: string[] = [];
    sut.scheduler.timers.once({ milliseconds: 1 }, () => {
      sut.scheduler.timers.once({ milliseconds: 0 }, () => order.push("scheduled"));
      order.push("scheduler returned");
    });

    sut.advance({ milliseconds: 1 });

    expect(order).toEqual(["scheduler returned", "scheduled"]);
  });

  test("scheduling a timer doesn't run the firing callback's pending microtasks", () => {
    const sut = new FakeManualRuntime(0);
    const order: string[] = [];
    sut.scheduler.timers.once({ milliseconds: 1 }, () => {
      sut.scheduler.microtasks.queue(() => order.push("microtask"));
      sut.scheduler.timers.once({ milliseconds: 10 }, () => {});
      order.push("callback end");
    });

    sut.advance({ milliseconds: 1 });

    expect(order).toEqual(["callback end", "microtask"]);
  });
});

describe("a clock read from a timer firing during a sleep", () => {
  test("doesn't make the other overdue intervals catch up, on a manual runtime", () => {
    const sut = new FakeManualRuntime(0);
    let fires = 0;
    sut.scheduler.timers.every({ milliseconds: 1 }, () => sut.clock.utcNow());
    sut.scheduler.timers.every({ milliseconds: 1 }, () => ++fires);

    sut.moveBy({ milliseconds: 10 }, { as: "sleep" });

    expect(fires).toEqual(1);
  });

  test("doesn't make the other overdue intervals catch up, on a sequential runtime", () => {
    const sut = new FakeSequentialRuntime([{ time: 0 }, { time: 10, as: "sleep" }]);
    let fires = 0;
    sut.clock.utcNow();
    sut.scheduler.timers.every({ milliseconds: 1 }, () => sut.clock.utcNow());
    sut.scheduler.timers.every({ milliseconds: 1 }, () => ++fires);

    sut.clock.utcNow();

    expect(fires).toEqual(1);
  });

  test("doesn't make the other overdue intervals catch up, when reads in callbacks don't step", () => {
    const sut = new FakeSequentialRuntime(
      [{ time: 0 }, { time: 10, as: "sleep" }, { time: 10 }],
      1,
    );
    let fires = 0;
    sut.clock.utcNow();
    sut.scheduler.timers.every({ milliseconds: 1 }, () => sut.clock.utcNow());
    sut.scheduler.timers.every({ milliseconds: 1 }, () => ++fires);

    sut.clock.utcNow();

    expect(fires).toEqual(1);
  });
});

describe("BaseSequentialRuntime time paused from depth", () => {
  // The read at 10 fires A (depth 1); A's read flows to 20 and fires B (depth 2).
  const readsWith = (timePausedFromDepth?: number) => {
    const sut = new FakeSequentialRuntime(
      [{ time: 0 }, { time: 10 }, { time: 20 }, { time: 30 }],
      timePausedFromDepth,
    );
    const reads: Record<string, number> = {};
    sut.clock.utcNow();
    sut.scheduler.timers.once({ milliseconds: 5 }, () => (reads.a = sut.clock.utcNow()));
    sut.scheduler.timers.once({ milliseconds: 15 }, () => (reads.b = sut.clock.utcNow()));
    sut.clock.utcNow();
    reads.next = sut.clock.utcNow();
    return reads;
  };

  test.each<[number | undefined, Record<string, number>]>([
    [undefined, { a: 30, b: 30, next: 30 }],
    [2, { a: 20, b: 15, next: 30 }],
    [1, { a: 5, b: 15, next: 20 }],
  ])("with depth %s, reads see %j", (timePausedFromDepth, expected) => {
    expect(readsWith(timePausedFromDepth)).toEqual(expected);
  });
});
