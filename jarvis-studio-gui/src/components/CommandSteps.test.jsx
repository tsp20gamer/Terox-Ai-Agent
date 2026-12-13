import { act, create } from "react-test-renderer";
import { expect, it, vi } from "vitest";
import CommandSteps from "./CommandSteps";

it("never reuses a message draft for the next step or recipient", async () => {
  let view;
  const first = { recipient: "Alex", app: "instagram", finish: vi.fn() };
  const next = { recipient: "Sam", app: "instagram", finish: vi.fn() };
  const render = (draft) => <CommandSteps rows={[]} draft={draft} />;
  await act(async () => {
    view = create(render(first));
  });
  const input = () => view.root.findByType("textarea");
  await act(async () => input().props.onChange({ target: { value: "Only for Alex" } }));
  await act(async () => view.update(render(first)));
  expect(input().props.value).toBe("Only for Alex");
  await act(async () => view.update(render(next)));
  expect(input().props.value).toBe("");
  await act(async () => view.root.findByType("form").props.onSubmit({ preventDefault() {} }));
  expect(next.finish).not.toHaveBeenCalled();
  await act(async () => view.unmount());
});
