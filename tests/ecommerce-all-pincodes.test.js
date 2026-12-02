import test from "node:test";
import assert from "node:assert/strict";
import { EcommerceFulfilmentMode } from "../src/constants/enums.js";
import {
  assertFulfilmentSelection,
  customerFulfilmentOptions,
  deriveDeliveryConfigured,
  mapFulfilmentSettings,
} from "../src/lib/ecommerce-fulfilment.js";

test("deliveryAllPincodes accepts any 6-digit pin and disables the pincode list", () => {
  const row = {
    deliveryEnabled: true,
    deliveryChargePaise: 0,
    serviceablePincodes: [],
    codEnabled: false,
    codPincodes: [],
    checkoutTaxConfig: {
      deliveryAllPincodes: true,
      supportedDestinationStates: ["Tamil Nadu", "Kerala"],
    },
  };

  assert.equal(deriveDeliveryConfigured(row), true);
  const mapped = mapFulfilmentSettings(row);
  assert.equal(mapped.deliveryEnabled, true);
  assert.equal(mapped.deliveryAllPincodes, true);

  const quoted = assertFulfilmentSelection(mapped, {
    mode: EcommerceFulfilmentMode.DELIVERY,
    pincode: "110001",
  });
  assert.equal(quoted.fulfilmentChargePaise, 0);

  const options = customerFulfilmentOptions(row, []);
  assert.equal(options.delivery.enabled, true);
  assert.equal(options.delivery.allPincodes, true);
  assert.equal(options.delivery.codEnabled, false);
});

test("a listed service area still rejects pins outside that list", () => {
  const row = {
    deliveryEnabled: true,
    deliveryChargePaise: 100,
    serviceablePincodes: ["682001"],
    checkoutTaxConfig: { deliveryAllPincodes: false },
  };
  assert.throws(
    () => assertFulfilmentSelection(mapFulfilmentSettings(row), {
      mode: EcommerceFulfilmentMode.DELIVERY,
      pincode: "110001",
    }),
    (err) => err.code === "FULFILMENT_UNAVAILABLE",
  );
});
