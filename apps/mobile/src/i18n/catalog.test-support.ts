import { getCurrentMessages, initializeGT } from "gt-react-native/testing";

import chineseCatalog from "./translations/zh.json";

export function chineseTestMessages() {
  initializeGT({ defaultLocale: "en", locale: "zh", translations: { zh: chineseCatalog } });
  const resolve = getCurrentMessages();
  initializeGT();
  return resolve;
}
