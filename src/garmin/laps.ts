import { Decoder, Stream, type LapMesg } from '@garmin/fitsdk';
import { unzipSync } from 'fflate/browser';

/** Bound both the downloaded archive and its expanded FIT data. */
export const MAX_LAP_DOWNLOAD_BYTES = 10 * 1024 * 1024;
export const MAX_LAP_FIT_BYTES = 16 * 1024 * 1024;

function fitBytes(bytes: Uint8Array): Uint8Array {
  if (bytes.byteLength > MAX_LAP_DOWNLOAD_BYTES) throw new Error('Activity file exceeds the 10 MB lap download limit.');
  if (bytes.byteLength >= 12 && Decoder.isFIT(Stream.fromByteArray(bytes))) return bytes;
  if (bytes[0] !== 0x50 || bytes[1] !== 0x4b) {
    throw new Error('Garmin did not return a FIT file or ZIP archive. Lap data is unavailable for this file format.');
  }

  let count = 0;
  const files = unzipSync(bytes, {
    filter: ({ name, originalSize, size }) => {
      if (!/\.fit$/i.test(name)) return false;
      if (++count > 1) throw new Error('The activity archive contains multiple FIT files; cannot safely identify a single activity.');
      if (originalSize > MAX_LAP_FIT_BYTES || size > MAX_LAP_FIT_BYTES) {
        throw new Error('Expanded FIT file exceeds the 16 MB lap decoding limit.');
      }
      return true;
    },
  });
  const [fit] = Object.values(files);
  if (!fit) throw new Error('The Garmin ZIP archive contains no FIT file.');
  return fit;
}

function numberOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
}

function isoDate(value: unknown): string | null {
  return value instanceof Date && Number.isFinite(value.getTime()) ? value.toISOString() : null;
}

function round(value: number, digits: number): number {
  return Number(value.toFixed(digits));
}

function label(value: unknown): string | number | null {
  return typeof value === 'string' || typeof value === 'number' ? value : null;
}

/** The SDK applies the official FIT unit scales and decodes enhanced speed fields. */
function summarizeLap(lap: LapMesg, index: number) {
  const distanceMeters = numberOrNull(lap.totalDistance);
  const timerSeconds = numberOrNull(lap.totalTimerTime);
  const recordedSpeed = numberOrNull(lap.enhancedAvgSpeed) ?? numberOrNull(lap.avgSpeed);
  const derivedSpeed = distanceMeters !== null && timerSeconds !== null && timerSeconds > 0
    ? distanceMeters / timerSeconds
    : null;
  const averageSpeedMps = recordedSpeed ?? derivedSpeed;
  const maxSpeedMps = numberOrNull(lap.enhancedMaxSpeed) ?? numberOrNull(lap.maxSpeed);
  return {
    lapNumber: index + 1,
    fitMessageIndex: numberOrNull(lap.messageIndex),
    startTimeUTC: isoDate(lap.startTime),
    distanceMeters,
    timerSeconds,
    elapsedSeconds: numberOrNull(lap.totalElapsedTime),
    averageSpeedMps,
    averageSpeedKmh: averageSpeedMps === null ? null : round(averageSpeedMps * 3.6, 3),
    averageSpeedSource: recordedSpeed !== null ? 'recorded' : derivedSpeed !== null ? 'distance / timer' : null,
    paceSecondsPerKm: averageSpeedMps !== null && averageSpeedMps > 0 ? round(1000 / averageSpeedMps, 2) : null,
    maxSpeedMps,
    maxSpeedKmh: maxSpeedMps === null ? null : round(maxSpeedMps * 3.6, 3),
    averageHeartRateBpm: numberOrNull(lap.avgHeartRate),
    maxHeartRateBpm: numberOrNull(lap.maxHeartRate),
    averageCadenceCyclesPerMinute: numberOrNull(lap.avgCadence),
    maxCadenceCyclesPerMinute: numberOrNull(lap.maxCadence),
    averagePowerWatts: numberOrNull(lap.avgPower),
    maxPowerWatts: numberOrNull(lap.maxPower),
    ascentMeters: numberOrNull(lap.totalAscent),
    descentMeters: numberOrNull(lap.totalDescent),
    calories: numberOrNull(lap.totalCalories),
    sport: label(lap.sport),
    intensity: label(lap.intensity),
    lapTrigger: label(lap.lapTrigger),
  };
}

/** Return only real, recorded lap messages, not arbitrary kilometre splits. */
export function decodeActivityLaps(bytes: Uint8Array) {
  const fit = fitBytes(bytes);
  if (fit.byteLength > MAX_LAP_FIT_BYTES) throw new Error('Expanded FIT file exceeds the 16 MB lap decoding limit.');
  const decoder = new Decoder(Stream.fromByteArray(fit));
  if (!decoder.checkIntegrity()) throw new Error('The original FIT file failed its integrity check; no partial lap data was returned.');
  const { messages, errors } = decoder.read({ mergeHeartRates: false });
  if (errors.length) throw new Error('The original FIT file could not be decoded completely; no partial lap data was returned.');
  return (messages.lapMesgs ?? []).map(summarizeLap);
}
