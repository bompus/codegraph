// Objects of settings that no plain declaration holds.
class Cart {
  static defaults = {
    /** Documented on a class property. */
    currency: 'USD', size: 1,
  };
}
const useCart = defineStore('cart', {
  /** Handed to a call. */
  persist: true, storage: 'local', padding: 'xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx',
}, { second: 1 });
const api = {
  load() { return 1; }, timeout: 5, padding: 'xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx',
};
window.App = {
  init() { return api.load(); },
  /** On a path, with functions. */
  theme: 'dark', padding: 'xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx',
};
App.wrapped = (makeConfig({ inParentheses: 1 }));
App.config = { retries: compute(2), nested: { deep: 1 } };
function setup() {
  return { record: 1, of: 'values', built: true };
}
module.exports = {
  /** On the file. */
  exportedSetting: 1,
};
export default defineConfig({
  server: { strictPort: true },
  /** On the file, from a call. */
  base: '/',
});
