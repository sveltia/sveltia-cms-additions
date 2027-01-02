/**
 * Tasks a platform runs within one instance, for the platforms whose requests all run in the same
 * one, e.g. a Durable Object.
 */

/**
 * Create the task runner of an instance.
 * @param {object} [options] Options.
 * @param {(running: Promise<void>) => void} [options.keepAlive] Function called with every task run
 * in the background, e.g. to keep the instance alive until it finishes.
 * @returns {{ runOnce: <T>(key: string, task: () => Promise<T>) => Promise<T>,
 * isRunning: (key: string) => boolean, runInBackground: (task: () => Promise<void>) => void,
 * settle: () => Promise<void> }} Runner.
 */
export const createTaskRunner = ({ keepAlive } = {}) => {
  /** @type {Map<string, Promise<any>>} */
  const shared = new Map();
  /** @type {Set<Promise<void>>} */
  const background = new Set();

  /**
   * Run a task, sharing it with the calls for the same key made while it runs.
   * @template T
   * @param {string} key Key.
   * @param {() => Promise<T>} task Task.
   * @returns {Promise<T>} Result.
   */
  const runOnce = (key, task) => {
    let running = shared.get(key);

    if (!running) {
      running = task().finally(() => {
        shared.delete(key);
      });
      shared.set(key, running);
    }

    return running;
  };

  /**
   * Check whether a task run with {@link runOnce} is still running.
   * @param {string} key Key.
   * @returns {boolean} Result.
   */
  const isRunning = (key) => shared.has(key);

  /**
   * Run a task without waiting for it. Nothing waits for its result either, so a failure is logged
   * rather than thrown.
   * @param {() => Promise<void>} task Task.
   */
  const runInBackground = (task) => {
    const running = Promise.resolve()
      .then(task)
      .catch((error) => {
        // eslint-disable-next-line no-console
        console.error(error);
      })
      .finally(() => {
        background.delete(running);
      });

    background.add(running);
    keepAlive?.(running);
  };

  /**
   * Wait for the tasks run in the background, including those they start, e.g. so a test can check
   * what they did.
   * @returns {Promise<void>}
   */
  const settle = async () => {
    while (background.size) {
      // eslint-disable-next-line no-await-in-loop
      await Promise.all(background);
    }
  };

  return { runOnce, isRunning, runInBackground, settle };
};

/**
 * The runners of {@link getTaskRunner}, by what they belong to.
 * @type {WeakMap<object, ReturnType<typeof createTaskRunner>>}
 */
const runners = new WeakMap();

/**
 * Get the task runner that belongs to an object, e.g. a tenant’s database, which is its own for as
 * long as the instance serving the tenant lives, so the calls about one tenant share their tasks.
 * @param {object} owner Object.
 * @returns {ReturnType<typeof createTaskRunner>} Runner.
 */
export const getTaskRunner = (owner) => {
  let runner = runners.get(owner);

  if (!runner) {
    runner = createTaskRunner();
    runners.set(owner, runner);
  }

  return runner;
};
