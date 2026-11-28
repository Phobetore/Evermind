import { data } from "../src/data/anna/index";
import { idle } from "../src/data/anna/kv";
import * as story from "../src/data/anna/story";

// The edition's own store, loaded without its interface, for the tests to set up what they look
// at: a test that had to click its way to a conversation would fail for reasons that have nothing
// to do with what it checks. The interface has no way to add a message without a model, so the
// story is reached too.

declare global {
  interface Window {
    evermindSeed?: { data: typeof data; story: typeof story; idle: typeof idle };
  }
}

window.evermindSeed = { data, story, idle };
