/** One thing at a time: what is asked for while another is going on doesn't start. */
export class Turn {
  private free: (() => void) | null = null;

  get taken() {
    return this.free !== null;
  }

  /** Lasts until the work ends, or until `release`, whichever comes first. */
  async take(work: () => unknown): Promise<void> {
    if (this.free) return;
    let free = () => {};
    const freed = new Promise<void>((resolve) => (free = resolve));
    this.free = free;
    try {
      await Promise.race([work(), freed]);
    } finally {
      // It may belong to another one by now.
      if (this.free === free) this.free = null;
    }
  }

  /** What mattered is done, even if there is something left to do, such as reading again. */
  release() {
    this.free?.();
    this.free = null;
  }
}
