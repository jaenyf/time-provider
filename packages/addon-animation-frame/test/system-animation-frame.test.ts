import { afterEach, beforeEach, describe, expect, test, vi } from "vite-plus/test";
import type { IRuntime } from "@time-provider/core";
import { SystemAnimationFrameScheduler } from "../src/system-animation-frame-scheduler.ts";

describe("SystemAnimationFrameScheduler", () => {
  function removeAnimationFrameAPI() {
    delete (globalThis as unknown as { requestAnimationFrame?: unknown }).requestAnimationFrame;
    delete (globalThis as unknown as { cancelAnimationFrame?: unknown }).cancelAnimationFrame;
  }

  function fakeRuntime(isDisposed = false): IRuntime<unknown> {
    return {
      scheduler: {},
      registerAddon: () => {},
      isDisposed,
      assertIsNotDisposed: () => {
        if (isDisposed) throw new Error("Invalid operation on a disposed runtime");
      },
    } as unknown as IRuntime<unknown>;
  }

  describe("without a native animation-frame API (e.g. plain Node.js)", () => {
    describe("missing all methods", () => {
      beforeEach(() => {
        removeAnimationFrameAPI();
      });

      test("constructor throws a clear error when missing API", () => {
        expect(() => new SystemAnimationFrameScheduler()).toThrow(
          "Environment does not support Animation frame API (are you in a browser?)",
        );
      });
      describe("missing requestAnimationFrame method", () => {
        beforeEach(() => {
          removeAnimationFrameAPI();
          globalThis.cancelAnimationFrame = () => {};
        });
        afterEach(() => {
          removeAnimationFrameAPI();
        });
        test("constructor throws a clear error when missing API", () => {
          expect(() => new SystemAnimationFrameScheduler()).toThrow(
            "Environment does not support Animation frame API (are you in a browser?)",
          );
        });
      });
      describe("missing cancelAnimationFrame method", () => {
        beforeEach(() => {
          removeAnimationFrameAPI();
          globalThis.requestAnimationFrame = (_callback: FrameRequestCallback): number => 0;
        });
        afterEach(() => {
          removeAnimationFrameAPI();
        });
        test("constructor throws a clear error when missing API", () => {
          expect(() => new SystemAnimationFrameScheduler()).toThrow(
            "Environment does not support Animation frame API (are you in a browser?)",
          );
        });
      });
    });
  });

  describe("with a native requestAnimationFrame available", () => {
    let calls = new Map<number, () => void>();
    let nextHandle = 1;
    beforeEach(() => {
      calls = new Map();
      nextHandle = 1;
      (globalThis as unknown as { requestAnimationFrame: unknown }).requestAnimationFrame = (
        callback: () => void,
      ) => {
        const handle = nextHandle++;
        calls.set(handle, callback);
        return handle;
      };
      (globalThis as unknown as { cancelAnimationFrame: unknown }).cancelAnimationFrame = (
        handle: number,
      ) => {
        calls.delete(handle);
      };
    });
    afterEach(() => {
      removeAnimationFrameAPI();
    });

    describe("addon initialization", () => {
      test("does not throw when addon has been initialized", () => {
        using sut = new SystemAnimationFrameScheduler();
        sut.applyToRuntime(fakeRuntime());
        expect(() => {
          using _handle = sut.scheduleFrame(() => {});
        }).not.toThrow();
      });
    });

    describe("addon facade", () => {
      test("applyToRuntime exposes a dedicated facade property on the runtime", () => {
        using sut = new SystemAnimationFrameScheduler();
        const runtime = fakeRuntime() as IRuntime<unknown> & { scheduler: { animation?: unknown } };
        sut.applyToRuntime(runtime);
        expect(runtime.scheduler.animation).toBeDefined();
      });
      test("the facade does not recursively re-expose itself", () => {
        using sut = new SystemAnimationFrameScheduler();
        const runtime = fakeRuntime() as IRuntime<unknown> & {
          scheduler: { animation?: { animation?: unknown } };
        };
        sut.applyToRuntime(runtime);
        expect(runtime.scheduler.animation?.animation).toBeUndefined();
      });
    });

    test("scheduling a frame on a disposed runtime throws", () => {
      using sut = new SystemAnimationFrameScheduler();
      sut.applyToRuntime(fakeRuntime(true));
      expect(() => sut.scheduleFrame(() => {})).toThrow("Invalid operation on a disposed runtime");
    });

    describe("dispose", () => {
      test("a new instance is not disposed", () => {
        using sut = new SystemAnimationFrameScheduler();
        expect(sut.isDisposed).toBe(false);
      });
      test("explicit dispose call disposes instance", () => {
        const sut = new SystemAnimationFrameScheduler();
        sut.dispose();
        expect(sut.isDisposed).toBe(true);
      });
      test("implicit dispose call disposes instance", () => {
        let sutRef: SystemAnimationFrameScheduler<unknown> | undefined = undefined;
        {
          using sut = new SystemAnimationFrameScheduler();
          sutRef = sut;
        }
        expect(sutRef.isDisposed).toBe(true);
      });
    });

    describe("SystemAnimationFrameHandle", () => {
      describe("dispose", () => {
        test("dispose is idempotent", () => {
          using sut = new SystemAnimationFrameScheduler();
          sut.applyToRuntime(fakeRuntime());
          const handle = sut.scheduleFrame(() => {});
          handle.dispose();
          handle.dispose();
          handle.dispose();
          handle.dispose();
          expect(handle.isDisposed).toBe(true);
        });
        test("isDisposed is true when the handle has been disposed", () => {
          using sut = new SystemAnimationFrameScheduler();
          sut.applyToRuntime(fakeRuntime());
          const handle = sut.scheduleFrame(() => {});
          handle.dispose();
          expect(handle.isDisposed).toBe(true);
        });
        test("isDisposed is false when the handle has not yet been disposed", () => {
          using sut = new SystemAnimationFrameScheduler();
          sut.applyToRuntime(fakeRuntime());
          using handle = sut.scheduleFrame(() => {});
          expect(handle.isDisposed).toBe(false);
        });
      });
      describe("abort", () => {
        test("handle is not aborted by default", () => {
          using sut = new SystemAnimationFrameScheduler();
          sut.applyToRuntime(fakeRuntime());
          using handle = sut.scheduleFrame(() => {});
          expect(handle.signal.aborted).toBe(false);
        });
        test("handle can be aborted", () => {
          using sut = new SystemAnimationFrameScheduler();
          sut.applyToRuntime(fakeRuntime());
          using handle = sut.scheduleFrame(() => {});
          handle.signal.dispatchEvent(new Event("abort"));
          expect(handle.signal.aborted).toBe(true);
        });
        test("abort does not throws when the handle is being disposed", () => {
          using sut = new SystemAnimationFrameScheduler();
          sut.applyToRuntime(fakeRuntime());
          using handle = sut.scheduleFrame(() => {});
          handle.dispose();
          handle.signal.dispatchEvent(new Event("abort"));
          expect(handle.signal.aborted).toBe(true);
        });
      });
    });

    test("delegates requestAnimationFrame to the native function", () => {
      const sut = new SystemAnimationFrameScheduler();
      sut.applyToRuntime(fakeRuntime());
      let called = false;
      sut.scheduleFrame(() => (called = true));
      expect(calls.size).toBe(1);
      [...calls.values()][0]?.();
      expect(called).toBe(true);
    });
    test("disposing handle delegates cancelAnimationFrame to the native function, once", () => {
      const cancel = vi.spyOn(globalThis, "cancelAnimationFrame");
      const sut = new SystemAnimationFrameScheduler();
      sut.applyToRuntime(fakeRuntime());
      const handle = sut.scheduleFrame(() => {});
      handle.dispose();
      handle.dispose();
      expect(cancel).toHaveBeenCalledExactlyOnceWith(1);
    });
    test("implicit dispose of a handle cancels its native frame", () => {
      const sut = new SystemAnimationFrameScheduler();
      sut.applyToRuntime(fakeRuntime());
      {
        using _handle = sut.scheduleFrame(() => {});
      }
      expect(calls.size).toBe(0);
    });
    test("a handle hands out the same signal on every read", () => {
      const sut = new SystemAnimationFrameScheduler();
      sut.applyToRuntime(fakeRuntime());
      using handle = sut.scheduleFrame(() => {});
      expect(handle.signal).toBe(handle.signal);
    });
  });
});
