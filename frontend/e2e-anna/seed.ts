import { data } from "../src/data/anna/index";
import { idle } from "../src/data/anna/kv";
import * as spend from "../src/data/anna/spendStore";
import * as story from "../src/data/anna/story";

// The edition's own store, loaded without its interface, for the tests to set up what they look
// at: a test that had to click its way to a conversation would fail for reasons that have nothing
// to do with what it checks. The interface has no way to add a message without a model, so the
// story is reached too, and the lines of Spending, which it has no way to add on another day.

declare global {
  interface Window {
    evermindSeed?: { data: typeof data; story: typeof story; spend: typeof spend; idle: typeof idle };
  }
}

window.evermindSeed = { data, story, spend, idle };
