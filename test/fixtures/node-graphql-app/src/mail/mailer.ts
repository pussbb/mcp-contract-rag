export interface Mail {
  to: string;
  subject: string;
  text: string;
}

/** Sends mail. Extend it for a real provider. */
export abstract class Mailer {
  abstract send(mail: Mail): Promise<void>;

  async sendAll(mails: Mail[]): Promise<void> {
    for (const mail of mails) await this.send(mail);
  }
}

/** Keeps mails in memory, for development and tests. */
export class MemoryMailer extends Mailer {
  readonly sent: Mail[] = [];

  async send(mail: Mail): Promise<void> {
    this.sent.push(mail);
  }
}
