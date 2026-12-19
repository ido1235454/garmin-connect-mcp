import { z } from 'zod';
import { toBase64 } from '../encoding.js';
import { FileTooLargeError, seg } from '../garmin/client.js';
import { decodeActivityLaps, MAX_LAP_DOWNLOAD_BYTES } from '../garmin/laps.js';
import { customTool, jsonResult, jsonTool } from './define.js';
import { activityId, checkRange, date, integer } from './schemas.js';

/** Base64 inflates ~33%; keep inline downloads well under Vercel's 4.5 MB response limit. */
export const MAX_INLINE_DOWNLOAD_BYTES = 3 * 1024 * 1024;

export const searchActivities = jsonTool({
  name: 'garmin_search_activities',
  title: 'Search activities',
  endpoint: 'GET /activitylist-service/activities/search/activities',
  description: [
    "Search and list the user's recorded activities (runs, rides, swims, strength sessions, hikes, dives…), newest first by default.",
    'Returns an array of activity summaries with: activityId, activityName, description, startTimeLocal/startTimeGMT, activityType, eventType,',
    'distance (meters), duration / movingDuration / elapsedDuration (seconds), elevationGain/Loss (meters), averageSpeed/maxSpeed (m/s),',
    'calories, averageHR/maxHR (bpm), cadence, power, training effect and more.',
    'Use this first to find activity IDs, then call garmin_get_activity for summary details or garmin_get_activity_laps for every recorded lap (including manual laps and intervals).',
    'All filters are optional and combined with AND. Paginate with `start` and `limit`.',
  ].join(' '),
  inputSchema: z.object({
    start: integer().min(0).optional().describe('Zero-based offset of the first activity to return, for pagination. Default 0.'),
    limit: integer()
      .min(1)
      .max(1000)
      .default(20)
      .describe('Maximum number of activities to return. Default 20 here (Garmin itself defaults to 99). Keep it small to save context.'),
    startDate: date('Only activities that started on or after this local date.').optional(),
    endDate: date('Only activities that started on or before this local date.').optional(),
    search: z.string().optional().describe('Free text matched against activity names and descriptions.'),
    activityType: z
      .string()
      .optional()
      .describe('Parent activity type key, e.g. running, cycling, swimming, walking, hiking, fitness_equipment, diving. Must be a parent type, not a subtype.'),
    activitySubType: z
      .string()
      .optional()
      .describe('Activity subtype key, e.g. trail_running or treadmill_running (with activityType=running), road_cycling or indoor_cycling (with activityType=cycling).'),
    excludedActivitySubType: z.array(z.string()).optional().describe('Subtype keys to exclude, e.g. ["treadmill_running"].'),
    eventType: z
      .string()
      .optional()
      .describe('Event classification key: race, training, recreation, fitness, specialEvent or uncategorized.'),
    favorite: z
      .union([z.literal(-1), z.literal(0), z.literal(1)])
      .optional()
      .describe('1 = only favorites, 0 = only non-favorites, -1 = no filter (default).'),
    excludeChildren: z
      .boolean()
      .optional()
      .describe('Exclude child activities of a multisport activity (e.g. the swim/bike/run legs of a triathlon). Garmin default: true.'),
    sortBy: z
      .string()
      .optional()
      .describe('Field to sort by, e.g. startLocal (default), name, distance, duration, elevationGain, calories.'),
    sortOrder: z.enum(['asc', 'desc']).optional().describe('Sort direction. Default desc (newest/largest first).'),
    minDistance: integer().min(0).optional().describe('Minimum distance in meters (inclusive).'),
    maxDistance: integer().min(0).optional().describe('Maximum distance in meters (inclusive).'),
    minDuration: integer().min(0).optional().describe('Minimum timer (moving) duration in seconds (inclusive).'),
    maxDuration: integer().min(0).optional().describe('Maximum timer (moving) duration in seconds (inclusive).'),
    minElapsedDuration: integer().min(0).optional().describe('Minimum elapsed duration including pauses, in seconds.'),
    maxElapsedDuration: integer().min(0).optional().describe('Maximum elapsed duration including pauses, in seconds.'),
    minElevation: integer().min(0).optional().describe('Minimum total elevation gain in meters.'),
    maxElevation: integer().min(0).optional().describe('Maximum total elevation gain in meters.'),
    minAvgPower: integer().min(0).optional().describe('Minimum average power in watts.'),
    upperLatitude: z.number().min(-90).max(90).optional().describe('Bounding box (start location) north edge, decimal degrees. Provide all four bounds.'),
    lowerLatitude: z.number().min(-90).max(90).optional().describe('Bounding box south edge, decimal degrees. Provide all four bounds.'),
    leftLongitude: z.number().min(-180).max(180).optional().describe('Bounding box west edge, decimal degrees. Provide all four bounds.'),
    rightLongitude: z.number().min(-180).max(180).optional().describe('Bounding box east edge, decimal degrees. Provide all four bounds.'),
    lowerMaxDepth: integer().min(0).optional().describe('Dives only: minimum of the max depth, in centimeters.'),
    upperMaxDepth: integer().min(0).optional().describe('Dives only: maximum of the max depth, in centimeters.'),
    minBottomTime: integer().min(0).optional().describe('Dives only: minimum bottom time in seconds.'),
    maxBottomTime: integer().min(0).optional().describe('Dives only: maximum bottom time in seconds.'),
    decoDive: z.boolean().optional().describe('Dives only: true = decompression dives, false = non-decompression dives.'),
    requiredField: z
      .array(z.string())
      .optional()
      .describe('Only return activities where all of these fields are non-null, e.g. ["averageHR", "avgPower"].'),
  }),
  validate: (args) => {
    const bbox = [args.upperLatitude, args.lowerLatitude, args.leftLongitude, args.rightLongitude];
    const set = bbox.filter((v) => v !== undefined && v !== null).length;
    if (set > 0 && set < 4) {
      return 'The location filter needs all four bounds: upperLatitude, lowerLatitude, leftLongitude and rightLongitude.';
    }
    if (args.startDate && args.endDate) return checkRange(args.startDate, args.endDate);
    return undefined;
  },
  request: (args) => ({ path: '/activitylist-service/activities/search/activities', query: { ...args } }),
});

export const getActivity = jsonTool({
  name: 'garmin_get_activity',
  title: 'Get activity details',
  endpoint: 'GET /activity-service/activity/{activityId}',
  description: [
    'Get the full detail of one activity: name, type, event type, time zone, device and metadata, the summary',
    '(distance m, duration s, speeds m/s, heart rate, power, cadence, calories, training effect, elevation),',
    'aggregate split summaries and dive or multisport info when relevant. These are NOT individual lap records.',
    'Get the activityId from garmin_search_activities. For individual laps, lap pace, speed or intervals, use garmin_get_activity_laps; for per-second samples, use garmin_download_activity_file.',
  ].join(' '),
  inputSchema: z.object({ activityId }),
  request: ({ activityId }) => ({ path: `/activity-service/activity/${seg(activityId)}` }),
});

export const getActivityWorkouts = jsonTool({
  name: 'garmin_get_activity_workouts',
  title: 'Get workouts performed in an activity',
  endpoint: 'GET /activity-service/activity/{activityId}/workouts',
  description:
    'List the structured workouts that were followed during an activity (workout name, sport, steps with targets, creation time). ' +
    'Returns an empty array when the activity was not a structured workout.',
  inputSchema: z.object({ activityId }),
  request: ({ activityId }) => ({ path: `/activity-service/activity/${seg(activityId)}/workouts` }),
});

export const getActivityLaps = customTool({
  name: 'garmin_get_activity_laps',
  title: 'Get individual activity laps',
  endpoint: 'GET /download-service/files/activity/{activityId}',
  description: [
    'Read every recorded Lap (manual laps, auto-laps, intervals and recovery laps) from the original Garmin FIT file in recording order.',
    'Returns activityId, lapCount and laps with lapNumber (1-based), distanceMeters, timerSeconds (excluding pauses), elapsedSeconds (including pauses),',
    'recorded average/max speeds in m/s and km/h, paceSecondsPerKm, heart rate (bpm), cadence (cycles/min), power (W), ascent/descent (m), and lap trigger when recorded.',
    'Average speed falls back to distance / timer time when missing; unavailable metrics are null. No artificial kilometre splits are generated.',
    'Use garmin_search_activities for the activityId. Prefer this tool over garmin_get_activity when asked about a specific lap or interval.',
    'Original FIT/ZIP downloads are capped at 10 MB and expanded FIT data at 16 MB. Some activities do not contain laps.',
  ].join(' '),
  inputSchema: z.object({ activityId }),
  run: async ({ activityId: id }, ctx) => {
    const file = await ctx.client.getBinary(`/download-service/files/activity/${seg(id)}`, { maxBytes: MAX_LAP_DOWNLOAD_BYTES });
    const laps = decodeActivityLaps(file.bytes);
    return jsonResult({
      noData: false,
      data: {
        activityId: id,
        source: 'original FIT lap messages',
        lapCount: laps.length,
        laps,
        ...(laps.length === 0 ? { noData: true, message: 'The original FIT file contains no recorded lap messages.' } : {}),
      },
    });
  },
});

export const downloadActivityFile = customTool({
  name: 'garmin_download_activity_file',
  title: 'Download original activity file (FIT)',
  endpoint: 'GET /download-service/files/activity/{activityId}',
  description: [
    'Download the original file recorded by the device for an activity, usually a ZIP containing the .FIT file with every sample',
    '(GPS track, heart rate, power, cadence…).',
    'When running locally with GARMIN_DOWNLOAD_DIR set, the file is saved there and the path is returned.',
    `Otherwise the file is returned inline as a base64 embedded resource, up to ${MAX_INLINE_DOWNLOAD_BYTES / 1024 / 1024} MB.`,
    'For activity summaries use garmin_get_activity; for individual recorded laps use garmin_get_activity_laps instead of downloading the file yourself.',
  ].join(' '),
  inputSchema: z.object({ activityId }),
  run: async ({ activityId: id }, ctx) => {
    const path = `/download-service/files/activity/${seg(id)}`;
    let file;
    try {
      // Saving to disk has no size limit; inline results must fit in one HTTP response.
      file = await ctx.client.getBinary(path, { maxBytes: ctx.saveFile ? undefined : MAX_INLINE_DOWNLOAD_BYTES });
    } catch (error) {
      if (!(error instanceof FileTooLargeError)) throw error;
      const size = error.declaredBytes ? `${formatKb(error.declaredBytes)}, ` : '';
      return {
        isError: true,
        content: [
          {
            type: 'text',
            text:
              `The file for activity ${id} is too large to return inline (${size}limit ${formatKb(error.maxBytes)}). ` +
              'Run the server locally (stdio) with GARMIN_DOWNLOAD_DIR set to save it to disk instead.',
          },
        ],
      };
    }
    const ext = file.contentType.includes('zip') ? 'zip' : file.contentType.includes('fit') ? 'fit' : 'bin';
    const filename = safeFilename(file.filename, `activity-${id}.${ext}`);
    const size = formatKb(file.bytes.byteLength);

    if (ctx.saveFile) {
      const target = await ctx.saveFile(filename, file.bytes);
      return { content: [{ type: 'text', text: `Saved activity ${id} (${file.contentType}, ${size}) to ${target}` }] };
    }

    return {
      content: [
        { type: 'text', text: `Activity ${id} original file: ${filename} (${file.contentType}, ${size}).` },
        {
          type: 'resource',
          resource: {
            uri: `garmin://activities/${id}/file/${encodeURIComponent(filename)}`,
            mimeType: file.contentType,
            blob: toBase64(file.bytes),
          },
        },
      ],
    };
  },
});

function formatKb(bytes: number): string {
  return `${(bytes / 1024).toFixed(1)} KB`;
}

/**
 * Reduce a server-supplied filename to a plain file name: last path segment only,
 * no control characters, and never `.`/`..` or empty.
 */
export function safeFilename(name: string | undefined, fallback: string): string {
  const base = (name ?? '').split(/[/\\]/).pop() ?? '';
  const cleaned = base.replace(/[\u0000-\u001f\u007f]/g, '').trim();
  return cleaned && cleaned !== '.' && cleaned !== '..' ? cleaned : fallback;
}

export const activityTools = [searchActivities, getActivity, getActivityLaps, getActivityWorkouts, downloadActivityFile];
