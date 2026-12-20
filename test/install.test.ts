import { assert } from "chai";
import { isApplePhone } from "../frontend/src/lib/install";

describe("wallet: install guide", () => {
  it("shows the Apple steps on an iPhone or iPad, and not on a Mac or Android phone", () => {
    const mac = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15";
    assert.isTrue(isApplePhone("Mozilla/5.0 (iPhone; CPU iPhone OS 18_5 like Mac OS X)", 5));
    assert.isTrue(isApplePhone(mac, 5)); // an iPad
    assert.isFalse(isApplePhone(mac, 0));
    assert.isFalse(isApplePhone("Mozilla/5.0 (Linux; Android 10; K)", 5));
  });
});
