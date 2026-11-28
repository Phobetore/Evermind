import { FakeHost, FakeStore } from "../src/data/anna/fake/store";
import { LOCALE, STORE } from "./keys";

// The platform's SDK as this suite serves it, at the address the edition imports it from. The
// store lives in the page's localStorage: Anna keeps it on its servers, from one opening to the
// next, and a reload here must find it the same way.

const saved = localStorage.getItem(STORE);
const store = saved ? FakeStore.load(saved) : new FakeStore();
const host = new FakeHost(store, { locale: localStorage.getItem(LOCALE) ?? undefined });

const save = () => localStorage.setItem(STORE, store.dump());

// Each write is kept as soon as it has had its effect, before its answer: a reload right after
// a click finds what the click wrote.
host.afterCall = (call) => {
  if (call === "set" || call === "delete") save();
};

/** What a test reaches from the page, to change the store under the edition. */
declare global {
  interface Window {
    evermindFake?: { store: FakeStore; host: FakeHost; save: () => void };
  }
}
window.evermindFake = { store, host, save };

export const AnnaAppRuntime = { connect: async () => host };
