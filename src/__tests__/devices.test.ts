import { describe, expect, it, vi } from "vitest";
import { deviceQuery } from "../tools/devices.js";

const versions = async () => [{ id: 42, version: "2.1", build: "07" }];

describe("device query mapping", () => {
  it("uses the server default for last activity on both API generations", async () => {
    expect((await deviceQuery({}, versions)).order).toBeUndefined();
    expect((await deviceQuery({ order: "last_active" }, versions)).order).toBeUndefined();
  });

  it.each(["name_asc", "name_desc"] as const)("keeps supported order %s", async order => {
    expect((await deviceQuery({ order }, versions)).order).toBe(order);
  });

  it("maps legacy named inputs to scoped search tokens and keeps pagination", async () => {
    expect(await deviceQuery({ name: "iPhone*", model: "iPhone 16", os_name: "iOS", os_version: "26.0", current_app_version: "42", device_key_values: "tier=pro", enabled: false, page_size: 10, next_cursor: "cursor" }, versions)).toEqual({
      query: 'name:"iPhone*" model:"iPhone 16" os_name:"iOS" os_version:"26.0" custom_tier:"pro" app_version:"2.1" app_build:"07"',
      enabled: false, order: undefined, format: "json", page_size: 10, next_cursor: "cursor",
    });
  });

  it("does not broaden unsupported device filters or look up a version first", async () => {
    const lookup = vi.fn(versions);
    await expect(deviceQuery({ device_id: "device-123*", current_app_version: 42 }, lookup)).rejects.toThrow("does not support UID");
    expect(lookup).not.toHaveBeenCalled();
  });

  it("handles numeric version IDs and never treats an unknown ID as an unfiltered query", async () => {
    expect((await deviceQuery({ current_app_version: 42 }, versions)).query).toContain('app_build:"07"');
    await expect(deviceQuery({ current_app_version: 999 }, versions)).rejects.toThrow("Invalid current_app_version");
  });

  it("keeps enabled and caps page size without a metadata request", async () => {
    const lookup = vi.fn(versions);
    expect(await deviceQuery({ enabled: true, page_size: 200 }, lookup)).toMatchObject({ enabled: true, page_size: 100 });
    expect(lookup).not.toHaveBeenCalled();
  });
});
