import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import { expect, it } from "vite-plus/test";

import "~/index.css";
import { render } from "../../test/render";
import { ProviderInstanceIcon } from "../components/chat/ProviderInstanceIcon";

it("gives Ajax his own icon, and leaves other local agents alone", async () => {
  const acp = ProviderDriverKind.make("acpRegistry");
  await using screen = await render(
    <>
      <span data-testid="ajax">
        <ProviderInstanceIcon driverKind={acp} displayName="Ajax" />
      </span>
      <span data-testid="other">
        <ProviderInstanceIcon driverKind={acp} displayName="Replay (dev)" />
      </span>
    </>,
  );
  const has = (id: string, slot: string) =>
    screen.getByTestId(id).element().querySelector(`[data-slot="${slot}"]`) !== null;
  expect(has("ajax", "ajax-icon")).toBe(true);
  expect(has("other", "ajax-icon")).toBe(false);
  expect(has("other", "acp-icon-fallback")).toBe(true);
});
