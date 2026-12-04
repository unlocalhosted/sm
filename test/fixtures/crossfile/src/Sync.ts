import { push } from '@fx/shared';

const { pull, pullQuietly } = require('./legacy');

// a class flag held across a call into a CommonJS file and one into a workspace package
export class Sync {
  pulling = false;
  pushing = false;
  resting = false;

  async down() {
    if (this.pulling) return;
    this.pulling = true;
    await pull();
    this.pulling = false;
  }

  async up(rows: unknown[]) {
    if (this.pushing) return;
    this.pushing = true;
    await push(rows);
    this.pushing = false;
  }

  // clean: pullQuietly catches
  async idle() {
    if (this.resting) return;
    this.resting = true;
    await pullQuietly();
    this.resting = false;
  }
}
