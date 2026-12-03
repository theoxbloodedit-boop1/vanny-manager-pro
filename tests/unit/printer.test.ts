import { describe, expect, it, vi } from "vitest";
import { findPrinterCharacteristic, writePrinterBytes } from "../../src/lib/printer";

const SERVICE = "000018f0-0000-1000-8000-00805f9b34fb";
const WRITE_NO_RESP = "00002af2-0000-1000-8000-00805f9b34fb";
type WriteFn = (value: BufferSource) => Promise<void>;

function characteristic(options: {
  uuid?: string;
  write?: boolean;
  writeWithoutResponse?: boolean;
  withResponse?: WriteFn;
  withoutResponse?: WriteFn;
}) {
  return {
    uuid: options.uuid ?? "00002af1-0000-1000-8000-00805f9b34fb",
    properties: {
      write: options.write ?? false,
      writeWithoutResponse: options.writeWithoutResponse ?? false,
    },
    ...(options.withResponse ? { writeValueWithResponse: options.withResponse } : {}),
    ...(options.withoutResponse ? { writeValueWithoutResponse: options.withoutResponse } : {}),
  };
}

describe("BLE ESC/POS printer adapter", () => {
  it("selects only a writable characteristic from the supported printer service", async () => {
    const readOnly = characteristic({ uuid: WRITE_NO_RESP });
    const writable = characteristic({
      uuid: WRITE_NO_RESP,
      writeWithoutResponse: true,
      withoutResponse: vi.fn(async (packet: BufferSource) => { void packet; }),
    });
    const selected = await findPrinterCharacteristic([
      { uuid: "0000180f-0000-1000-8000-00805f9b34fb", getCharacteristics: async () => [writable] },
      { uuid: SERVICE, getCharacteristics: async () => [readOnly, writable] },
    ]);
    expect(selected).toBe(writable);
    await expect(findPrinterCharacteristic([
      { uuid: "0000180f-0000-1000-8000-00805f9b34fb", getCharacteristics: async () => [writable] },
    ])).resolves.toBeUndefined();
  });

  it("uses supported write mode and splits output into BLE-safe 20-byte packets", async () => {
    const write = vi.fn(async (packet: BufferSource) => { void packet; });
    const selected = characteristic({ writeWithoutResponse: true, withoutResponse: write });
    await writePrinterBytes(selected, new Uint8Array(45));
    expect(write).toHaveBeenCalledTimes(3);
    expect(write.mock.calls.map(([packet]) => packet.byteLength)).toEqual([20, 20, 5]);
  });

  it("falls back to write-with-response when that is the only supported mode", async () => {
    const write = vi.fn(async (packet: BufferSource) => { void packet; });
    await writePrinterBytes(
      characteristic({ write: true, withResponse: write }),
      new Uint8Array([1, 2, 3]),
    );
    expect(write).toHaveBeenCalledOnce();
    const packet = write.mock.calls[0]![0];
    expect(packet).toBeInstanceOf(ArrayBuffer);
    expect(Array.from(new Uint8Array(packet as ArrayBuffer))).toEqual([1, 2, 3]);
  });

  it("does not send data through a characteristic without write support", async () => {
    await expect(writePrinterBytes(characteristic({}), new Uint8Array([1]))).rejects.toThrow(/écriture/i);
  });
});
