/**
 * Bluetooth LE thermal printers via Web Bluetooth and ESC/POS.
 *
 * This is intentionally GATT-only: Web Bluetooth cannot connect to Bluetooth
 * Classic/SPP printers. The peripheral must expose the supported printer
 * service and a writable characteristic; an operating-system pairing alone
 * is not enough.
 */
const PRINTER_SERVICE = "000018f0-0000-1000-8000-00805f9b34fb";
const WRITE_CHAR = "00002af1-0000-1000-8000-00805f9b34fb";
const WRITE_NO_RESP_CHAR = "00002af2-0000-1000-8000-00805f9b34fb";
const BLE_SAFE_CHUNK_BYTES = 20;

interface GattCharacteristicLike {
  uuid: string;
  properties?: { write?: boolean; writeWithoutResponse?: boolean };
  writeValueWithResponse?: (value: BufferSource) => Promise<void>;
  writeValueWithoutResponse?: (value: BufferSource) => Promise<void>;
}

interface GattServiceLike {
  uuid: string;
  getCharacteristics: () => Promise<GattCharacteristicLike[]>;
}

interface GattServerLike {
  connected: boolean;
  getPrimaryServices: () => Promise<GattServiceLike[]>;
}

interface BluetoothDeviceLike extends EventTarget {
  name?: string | null;
  gatt?: {
    connected: boolean;
    connect: () => Promise<GattServerLike>;
    disconnect: () => void;
  };
}

interface BluetoothLike {
  requestDevice: (options: {
    acceptAllDevices: boolean;
    optionalServices: string[];
  }) => Promise<BluetoothDeviceLike>;
  getAvailability?: () => Promise<boolean>;
}

/** Return false for unsupported/insecure contexts, null when radio status is unknown. */
export async function getBluetoothAvailability(): Promise<boolean | null> {
  if (typeof navigator === "undefined" || typeof window === "undefined" || !window.isSecureContext) {
    return false;
  }
  const bluetooth = (navigator as Navigator & { bluetooth?: BluetoothLike }).bluetooth;
  if (!bluetooth) return false;
  if (!bluetooth.getAvailability) return null;
  return bluetooth.getAvailability();
}

export interface PrinterDevice {
  device: BluetoothDeviceLike;
  server: GattServerLike;
  characteristic: GattCharacteristicLike;
}

/** Select only a writable GATT characteristic from the known printer service. */
export async function findPrinterCharacteristic(
  services: GattServiceLike[],
): Promise<GattCharacteristicLike | undefined> {
  const printerService = services.find((service) => service.uuid.toLowerCase() === PRINTER_SERVICE);
  if (!printerService) return undefined;
  const characteristics = await printerService.getCharacteristics();
  const writable = characteristics.filter((characteristic) =>
    (characteristic.properties?.write && characteristic.writeValueWithResponse) ||
    (characteristic.properties?.writeWithoutResponse && characteristic.writeValueWithoutResponse),
  );
  // Prefer the documented no-response/write UUIDs, then any actually-writable
  // characteristic in this known printer service.
  return (
    writable.find((candidate) => candidate.uuid.toLowerCase() === WRITE_NO_RESP_CHAR) ??
    writable.find((candidate) => candidate.uuid.toLowerCase() === WRITE_CHAR) ??
    writable[0]
  );
}

/** Request a BLE device and connect to its supported ESC/POS GATT service. */
export async function connectPrinter(): Promise<PrinterDevice> {
  if (
    typeof navigator === "undefined" ||
    !("bluetooth" in navigator) ||
    !window.isSecureContext
  ) {
    throw new Error(
      "Bluetooth BLE nécessite un navigateur compatible et une connexion HTTPS. Utilisez Chrome ou Edge sur un appareil compatible.",
    );
  }

  const bluetooth = (navigator as Navigator & { bluetooth?: BluetoothLike }).bluetooth;
  if (!bluetooth?.requestDevice) {
    throw new Error("Web Bluetooth n’est pas disponible dans ce navigateur ou sur cet appareil.");
  }

  const device = await bluetooth.requestDevice({
    acceptAllDevices: true,
    optionalServices: [PRINTER_SERVICE],
  });
  if (!device.gatt) throw new Error("Cet appareil ne fournit pas de connexion Bluetooth GATT.");

  let server: GattServerLike;
  try {
    server = await device.gatt.connect();
    const services = (await server.getPrimaryServices()) as GattServiceLike[];
    const printerService = services.find((service) => service.uuid.toLowerCase() === PRINTER_SERVICE);
    if (!printerService) {
      throw new Error(
        "Imprimante non compatible : service BLE ESC/POS pris en charge introuvable. Les imprimantes Bluetooth Classic/SPP nécessitent une application native ou un pont local.",
      );
    }

    const characteristic = await findPrinterCharacteristic(services);

    if (!characteristic) {
      throw new Error("Aucune caractéristique BLE d’écriture compatible n’est exposée par l’imprimante.");
    }
    return { device, server, characteristic };
  } catch (error) {
    if (device.gatt?.connected) device.gatt.disconnect();
    throw error;
  }
}

/** Disconnect the printer. */
export async function disconnectPrinter(printer: PrinterDevice | null): Promise<void> {
  if (printer?.device?.gatt?.connected) {
    printer.device.gatt.disconnect();
  }
}

/** Send raw bytes using the characteristic's supported write mode. */
export async function writePrinterBytes(
  characteristic: GattCharacteristicLike,
  bytes: Uint8Array,
  chunkBytes = BLE_SAFE_CHUNK_BYTES,
): Promise<void> {
  if (!Number.isInteger(chunkBytes) || chunkBytes < 1) {
    throw new Error("Taille de paquet Bluetooth invalide.");
  }
  const writeWithoutResponse =
    characteristic.properties?.writeWithoutResponse && characteristic.writeValueWithoutResponse
      ? characteristic.writeValueWithoutResponse.bind(characteristic)
      : undefined;
  const writeWithResponse =
    characteristic.properties?.write && characteristic.writeValueWithResponse
      ? characteristic.writeValueWithResponse.bind(characteristic)
      : undefined;
  const write = writeWithoutResponse ?? writeWithResponse;
  if (!write) throw new Error("La connexion n’expose aucun mode d’écriture compatible.");

  for (let offset = 0; offset < bytes.length; offset += chunkBytes) {
    const packet = bytes.slice(offset, Math.min(offset + chunkBytes, bytes.length));
    await write(packet.buffer as ArrayBuffer);
  }
}

async function writeBytes(printer: PrinterDevice, bytes: Uint8Array): Promise<void> {
  if (!printer.device?.gatt?.connected) {
    throw new Error("La connexion à l’imprimante a été perdue. Reconnectez-la puis réessayez.");
  }
  await writePrinterBytes(printer.characteristic, bytes);
}

/** Encode a string to UTF-8 bytes. */
function encode(text: string): Uint8Array {
  return new TextEncoder().encode(text);
}

/**
 * Render a sale ticket to ESC/POS bytes and print it.
 * `lines` are already-formatted strings (see buildTicket).
 */
export async function printTicket(
  printer: PrinterDevice,
  title: string,
  lines: string[],
): Promise<void> {
  const out: Uint8Array[] = [];

  // Initialize printer, center-align, bold title.
  out.push(encode("\x1b\x40")); // reset
  out.push(encode("\x1b\x61\x01")); // center
  out.push(encode("\x1b\x45\x01")); // bold on
  out.push(encode(title + "\n"));
  out.push(encode("\x1b\x45\x00")); // bold off
  out.push(encode("\x1b\x61\x00")); // left

  for (const line of lines) {
    out.push(encode(line + "\n"));
  }

  // Feed + cut.
  out.push(encode("\x1b\x64\x03")); // feed 3 lines
  out.push(new Uint8Array([0x1d, 0x56, 0x00])); // cut

  for (const chunk of out) {
    await writeBytes(printer, chunk);
  }
}

/**
 * Build the ticket lines for a sale (pure formatting, no Bluetooth).
 * Exported so the UI can preview the ticket before printing.
 */
export function buildTicket(opts: {
  orgName: string;
  branchName: string;
  dateLabel: string;
  items: { name: string; qty: number; unitPrice: string; total: string }[];
  total: string;
  payment: string;
  seller: string;
}): string[] {
  const { orgName, branchName, dateLabel, items, total, payment, seller } = opts;
  const sep = "--------------------------";
  const lines: string[] = [
    sep,
    orgName,
    branchName,
    dateLabel,
    sep,
  ];
  for (const it of items) {
    lines.push(`${it.name}  ${it.qty} x ${it.unitPrice}`);
    lines.push(`                    ${it.total}`);
  }
  lines.push(sep);
  lines.push(`TOTAL                 ${total}`);
  lines.push(`PAIEMENT              ${payment}`);
  lines.push(sep);
  lines.push(`Vendeur : ${seller}`);
  lines.push("Merci de votre visite !");
  return lines;
}
