export class CommandNotificationLedger {
  private readonly entries = new Set<string>();

  constructor(private readonly limit = 256) {}

  has(key: string) {
    return this.entries.has(key);
  }

  claim(key: string) {
    if (this.entries.has(key)) return false;
    this.entries.add(key);
    if (this.entries.size > this.limit) {
      const oldest = this.entries.values().next().value;
      if (oldest !== undefined) this.entries.delete(oldest);
    }
    return true;
  }
}
