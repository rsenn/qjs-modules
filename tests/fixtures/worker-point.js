/* tests/fixtures/worker-point.js: a registered class for both sides of test-worker.js */
import { deserializeSymbol, register, serializeSymbol } from 'structured-data';

export class Point {
  #x;

  constructor(x) {
    this.#x = x;
  }

  get x() {
    return this.#x;
  }

  static [serializeSymbol](p) {
    return p.#x;
  }

  static [deserializeSymbol](x) {
    return new Point(x);
  }
}

register(Point);
