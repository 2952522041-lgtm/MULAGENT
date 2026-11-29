import type { ChildProcess } from "node:child_process";

/** Coordinates filesystem maintenance with requests, private turns, and the viewers of one run. */
export class RunActivity {
  private readonly requests = new Map<string, Set<Promise<unknown>>>();
  private readonly maintenance = new Map<string, Promise<unknown>>();
  private readonly deleting = new Set<string>();
  private readonly controllers = new Map<string, AbortController>();
  private readonly viewers = new Map<string, Set<ChildProcess>>();

  isDeleting(id: string): boolean { return this.deleting.has(id); }

  signal(id: string, shutdown: AbortSignal): AbortSignal {
    let controller = this.controllers.get(id);
    if (!controller) this.controllers.set(id, controller = new AbortController());
    return AbortSignal.any([shutdown, controller.signal]);
  }

  trackViewer(id: string, child: ChildProcess): void {
    const children = this.viewers.get(id) ?? new Set();
    children.add(child);
    this.viewers.set(id, children);
    child.once("exit", () => {
      children.delete(child);
      if (!children.size) this.viewers.delete(id);
    });
  }

  hasViewers(id: string): boolean { return Boolean(this.viewers.get(id)?.size); }

  async request<T>(id: string, work: () => Promise<T>): Promise<T> {
    while (this.maintenance.has(id)) {
      if (this.deleting.has(id)) throw new Error("运行正在删除");
      await this.maintenance.get(id)!.catch(() => {});
    }
    const requests = this.requests.get(id) ?? new Set();
    this.requests.set(id, requests);
    const task = Promise.resolve().then(work);
    requests.add(task);
    try { return await task; }
    finally {
      requests.delete(task);
      if (!requests.size) this.requests.delete(id);
    }
  }

  async exclusive<T>(id: string, deleting: boolean, work: () => Promise<T>): Promise<T> {
    while (this.maintenance.has(id)) {
      if (this.deleting.has(id)) throw new Error("运行正在删除");
      await this.maintenance.get(id)!.catch(() => {});
    }
    if (deleting) this.deleting.add(id);
    const task = Promise.resolve().then(async () => {
      if (deleting) this.controllers.get(id)?.abort(new Error("运行正在删除"));
      await Promise.allSettled(this.requests.get(id) ?? []);
      if (deleting) {
        await this.stopViewers(id);
      }
      return work();
    });
    this.maintenance.set(id, task);
    try { return await task; }
    finally {
      this.maintenance.delete(id);
      this.deleting.delete(id);
      if (deleting) this.controllers.delete(id);
    }
  }

  idle(id: string): boolean {
    return !this.maintenance.has(id) && !this.requests.has(id) && !this.hasViewers(id);
  }

  private async stopViewers(id: string): Promise<void> {
    await Promise.all([...(this.viewers.get(id) ?? [])].map(child => new Promise<void>((resolve, reject) => {
      const signalGroup = (signal: NodeJS.Signals) => {
        try {
          if (process.platform !== "win32" && child.pid) process.kill(-child.pid, signal);
          else child.kill(signal);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ESRCH") reject(error);
        }
      };
      const timer = setTimeout(() => signalGroup("SIGKILL"), 3000);
      child.once("exit", () => { clearTimeout(timer); resolve(); });
      signalGroup("SIGTERM");
    })));
  }

  async drain(): Promise<void> {
    await Promise.allSettled([...this.maintenance.values(), ...[...this.requests.values()].flatMap(s => [...s])]);
    await Promise.all([...this.viewers.keys()].map(id => this.stopViewers(id)));
  }
}
