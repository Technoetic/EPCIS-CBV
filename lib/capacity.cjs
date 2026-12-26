'use strict';

// Quantitative capacity & Hot-NVMe exhaustion estimator for manufacturing traceability.
// Fixes mixed-unit (GiB vs decimal TB) headroom distortion and separately tracks
// unpartitioned cumulative tables (serialized_units + unit_genealogy + ingest_receipts) per Section 2.6.

const GIB = 1024 ** 3;
const TIB = 1024 ** 4;
const GB = 1000 ** 3;
const TB = 1000 ** 4;

// Row sizes: 100,000 synthetic rows per table in the Full kit on PostgreSQL 17.5
// (PGlite, 8 KiB pages), pg_table_size and pg_indexes_size divided by the rows,
// rounded up. Freshly loaded, so without bloat. The measured bytes per row were
// units 256.3 + 94.3, genealogy 149.3 + 244.7, receipts 93.5 + 75.0,
// operations 200.7 + 210.7, measurements 222.2 + 161.1 (heap + index).
const ROW_SIZE_SOURCE = 'PGlite (PostgreSQL 17.5), Full kit, 100,000 freshly loaded synthetic rows per table, rounded up';

const DEFAULTS = Object.freeze({
  lines: 10,
  ratePerLineSec: 1,
  hoursPerDay: 24,
  daysPerYear: 300,
  opsPerUnit: 8,
  partsPerUnit: 5,
  testsPerUnit: 4,
  hotYears: 2,
  retentionYears: 15,
  diskDecimalTb: 7.68,
  coldCompressionRatio: 4.5,
  telemetryDevices: 0,
  telemetryHz: 10,
  telemetryHotDays: 7,
  telemetryColdDays: 173,
  telemetryCompressRatio: 10,
  // Upper end of the range: page bloat, longer codes and more measured values.
  // An assumption, not a measurement.
  growthFactor: 1.5,
  unitRowBytes: 260,
  unitIdxMult: 0.37,
  opRowBytes: 205,
  receiptRowBytes: 95,
  receiptIdxMult: 0.8,
  opIdxMult: 1.05,
  genRowBytes: 150,
  genIdxMult: 1.65,
  testRowBytes: 225,
  testIdxMult: 0.73,
  // Not measured: the kit has no telemetry table.
  telRowBytes: 96,
  telIdxMult: 0.8,
});

// [smallest, largest, whole number]. A smallest value of 0 means "above zero",
// except for counts that may be zero.
const RANGES = Object.freeze({
  lines: [1, 100000, true],
  ratePerLineSec: [0, 100000],
  hoursPerDay: [0, 24],
  daysPerYear: [1, 366, true],
  opsPerUnit: [0, 10000, true],
  partsPerUnit: [0, 100000, true],
  testsPerUnit: [0, 100000, true],
  hotYears: [0, 100],
  retentionYears: [0, 100],
  diskDecimalTb: [0, 1000000],
  coldCompressionRatio: [0, 1000],
  telemetryDevices: [0, 10000000, true],
  telemetryHz: [0, 1000000],
  telemetryHotDays: [0, 36600, true],
  telemetryColdDays: [0, 36600, true],
  telemetryCompressRatio: [0, 1000],
  growthFactor: [1, 10],
});
const RATIO = [0, 1000];
const ROW_BYTES = [0, 1000000];

function invalid(message) {
  const error = new Error(message);
  error.code = 'InvalidInput';
  return error;
}

function checkInput(cfg) {
  for (const [key, value] of Object.entries(cfg)) {
    if (!Object.hasOwn(DEFAULTS, key)) throw invalid(`Unknown capacity parameter ${key}`);
    const [low, high, whole] = RANGES[key] || (key.endsWith('Mult') ? RATIO : ROW_BYTES);
    const count = whole && low === 0;
    const ok = typeof value === 'number' && Number.isFinite(value) && value <= high &&
      (count || whole ? value >= low : low ? value >= low : value > 0) && (!whole || Number.isInteger(value));
    if (ok) continue;
    const wanted = count ? `zero or a positive number, whole, at most ${high}` : `a positive number${whole ? ', whole' : ''}${low > 1 ? `, at least ${low}` : ''}, at most ${high}`;
    throw invalid(`Invalid capacity parameter ${key}: must be ${wanted} (got ${value})`);
  }
}

function round2(n) {
  return Math.round(n * 100) / 100;
}

function estimateCapacity(input = {}) {
  const given = Object.fromEntries(Object.entries(input).filter(([, v]) => v !== undefined));
  const cfg = { ...DEFAULTS, ...given };
  checkInput(cfg);
  // Data cannot stay hot for longer than it is kept.
  cfg.hotYears = Math.min(cfg.hotYears, cfg.retentionYears);
  const unitsPerDay = cfg.lines * cfg.ratePerLineSec * 3600 * cfg.hoursPerDay;

  const table = (partitioned, perUnit, rowBytes, idxMult) => ({
    partitioned,
    rowsPerDay: unitsPerDay * perUnit,
    heapBytesDay: unitsPerDay * perUnit * rowBytes,
    indexBytesDay: unitsPerDay * perUnit * rowBytes * idxMult,
  });
  const tables = {
    serialized_units: table(false, 1, cfg.unitRowBytes, cfg.unitIdxMult),
    unit_genealogy: table(false, cfg.partsPerUnit, cfg.genRowBytes, cfg.genIdxMult),
    ingest_receipts: table(false, cfg.opsPerUnit + cfg.testsPerUnit, cfg.receiptRowBytes, cfg.receiptIdxMult),
    operation_executions: table(true, cfg.opsPerUnit, cfg.opRowBytes, cfg.opIdxMult),
    test_measurements: table(true, cfg.testsPerUnit, cfg.testRowBytes, cfg.testIdxMult),
  };

  let dailyHeapBytes = 0;
  let dailyIndexBytes = 0;
  let dailyPartitionedTotal = 0;
  let dailyPartitionedHeap = 0;
  let dailyUnpartitionedTotal = 0;

  for (const t of Object.values(tables)) {
    const total = t.heapBytesDay + t.indexBytesDay;
    dailyHeapBytes += t.heapBytesDay;
    dailyIndexBytes += t.indexBytesDay;
    if (t.partitioned) {
      dailyPartitionedTotal += total;
      dailyPartitionedHeap += t.heapBytesDay;
    } else {
      dailyUnpartitionedTotal += total;
    }
  }

  const dailyTotalBytes = dailyHeapBytes + dailyIndexBytes;
  const yearlyTotalBytes = dailyTotalBytes * cfg.daysPerYear;
  const retentionRawBytes = yearlyTotalBytes * cfg.retentionYears;

  const hotWindowBytes = yearlyTotalBytes * cfg.hotYears;
  const diskBytes = cfg.diskDecimalTb * TB;

  // Headroom with matching units (decimal vs binary yield the same exact ratio!)
  const headroom = (bytes) => round2(((diskBytes - bytes) / diskBytes) * 100);
  const hotHeadroomPct = headroom(hotWindowBytes);

  // Cumulative Hot NVMe reality: partitioned tables stay capped at hotYears,
  // while unpartitioned serialized_units + unit_genealogy + ingest_receipts grow across all retentionYears.
  const partitionedHotBytes = dailyPartitionedTotal * cfg.daysPerYear * cfg.hotYears;
  const unpartitionedPerYearBytes = dailyUnpartitionedTotal * cfg.daysPerYear;
  const lastYearBytes = partitionedHotBytes + unpartitionedPerYearBytes * cfg.retentionYears;

  // Cold archive: detached partitioned tables only (heap-only when retention_keep_index=false)
  const coldPartitionedHeapBytes = dailyPartitionedHeap * cfg.daysPerYear * cfg.retentionYears;
  const coldCompressedHeapBytes = coldPartitionedHeapBytes / cfg.coldCompressionRatio;

  // Optional in-cluster telemetry footprint
  const telRawDay = cfg.telemetryDevices * cfg.telemetryHz * 3600 * cfg.hoursPerDay * cfg.telRowBytes * (1 + cfg.telIdxMult);
  const telemetryAfter = (days) => telRawDay * Math.min(days, cfg.telemetryHotDays) +
    (telRawDay * Math.min(Math.max(days - cfg.telemetryHotDays, 0), cfg.telemetryColdDays)) / cfg.telemetryCompressRatio;
  const telemetryDays = telRawDay ? cfg.telemetryHotDays + cfg.telemetryColdDays : 0;
  const telemetryOnDiskBytes = telemetryAfter(telemetryDays);

  // What telemetry keeps on the disk is not there for the tables. The disk can fill
  // during initial growth, before the hot window is full.
  const yearsUntilFull = (factor) => {
    const free = diskBytes - telemetryOnDiskBytes;
    const years = free <= hotWindowBytes * factor
      ? free / (yearlyTotalBytes * factor)
      : (free - partitionedHotBytes * factor) / (unpartitionedPerYearBytes * factor);
    if (years * 365 >= telemetryDays) return round2(years);
    // Full while telemetry itself is still growing to its full size.
    let low = 0;
    let high = telemetryDays;
    for (let i = 0; i < 60; i++) {
      const day = (low + high) / 2;
      const t = day / 365;
      const used = telemetryAfter(day) + factor * (Math.min(t, cfg.hotYears) * (yearlyTotalBytes - unpartitionedPerYearBytes) + t * unpartitionedPerYearBytes);
      if (used < diskBytes) low = day;
      else high = day;
    }
    return round2(high / 365);
  };
  const yearsUntilHotFull = yearsUntilFull(1);

  const f = cfg.growthFactor;
  const horizon = yearsUntilFull(f);
  const span = horizon === yearsUntilHotFull ? `${horizon}` : `${horizon} to ${yearsUntilHotFull}`;
  const telemetryTib = round2(telemetryOnDiskBytes / TIB);
  let warning = null;
  if (telemetryOnDiskBytes > diskBytes) {
    warning = `The telemetry that is kept (${telemetryTib} TiB) alone is larger than the ${cfg.diskDecimalTb} TB disk (${round2(diskBytes / TIB)} TiB), which is full around year ${span}. Keep telemetry on its own volume or for fewer days.`;
  } else if (Math.max(hotWindowBytes, lastYearBytes) * f + telemetryOnDiskBytes > diskBytes) {
    warning = `Unpartitioned growth plus hot partitions${telemetryOnDiskBytes ? ` plus ${telemetryTib} TiB telemetry` : ''} will exceed ${cfg.diskDecimalTb} TB NVMe around year ${span}. Plan expansion or archival partitioning.`;
  }

  return {
    assumptions: {
      lines: cfg.lines,
      ratePerLineSec: cfg.ratePerLineSec,
      hoursPerDay: cfg.hoursPerDay,
      daysPerYear: cfg.daysPerYear,
      unitsPerDay,
      opsPerUnit: cfg.opsPerUnit,
      partsPerUnit: cfg.partsPerUnit,
      testsPerUnit: cfg.testsPerUnit,
      hotYears: cfg.hotYears,
      retentionYears: cfg.retentionYears,
      diskDecimalTb: cfg.diskDecimalTb,
      diskBinaryTib: round2(diskBytes / TIB),
      coldCompressionRatio: cfg.coldCompressionRatio,
      growthFactor: f,
      rowSizeSource: ROW_SIZE_SOURCE,
      rowBytes: Object.fromEntries(Object.entries({
        serialized_units: [cfg.unitRowBytes, cfg.unitIdxMult],
        unit_genealogy: [cfg.genRowBytes, cfg.genIdxMult],
        ingest_receipts: [cfg.receiptRowBytes, cfg.receiptIdxMult],
        operation_executions: [cfg.opRowBytes, cfg.opIdxMult],
        test_measurements: [cfg.testRowBytes, cfg.testIdxMult],
      }).map(([name, [heap, mult]]) => [name, { heap, index: round2(heap * mult) }])),
      note: 'Row sizes are assumptions. Includes a persistent receipt per fact. Size audit, EPCIS, quarantine, WAL and backups separately. Recalibrate with pg_relation_size() and pg_indexes_size().',
    },
    daily: {
      heapGib: round2(dailyHeapBytes / GIB),
      indexGib: round2(dailyIndexBytes / GIB),
      totalGib: round2(dailyTotalBytes / GIB),
      totalGb: round2(dailyTotalBytes / GB),
      indexToHeapRatio: round2(dailyIndexBytes / dailyHeapBytes),
    },
    yearly: {
      totalTib: round2(yearlyTotalBytes / TIB),
      totalTb: round2(yearlyTotalBytes / TB),
      unpartitionedTib: round2(unpartitionedPerYearBytes / TIB),
      receiptsTib: round2((tables.ingest_receipts.heapBytesDay + tables.ingest_receipts.indexBytesDay) * cfg.daysPerYear / TIB),
    },
    retention: {
      rawUncompressedTib: round2(retentionRawBytes / TIB),
      rawUncompressedTb: round2(retentionRawBytes / TB),
      coldHeapOnlyCompressedTib: round2(coldCompressedHeapBytes / TIB),
      coldHeapOnlyCompressedTb: round2(coldCompressedHeapBytes / TB),
    },
    hotTier: {
      windowTotalTib: round2(hotWindowBytes / TIB),
      windowTotalTb: round2(hotWindowBytes / TB),
      trueHeadroomPct: hotHeadroomPct,
      telemetryTib,
      headroomWithTelemetryPct: headroom(hotWindowBytes + telemetryOnDiskBytes),
      // In the last year of retention, with the telemetry that is kept.
      year15HotWithUnpartitionedTib: round2((lastYearBytes + telemetryOnDiskBytes) / TIB),
      yearsUntilHotVolumeFull: yearsUntilHotFull,
      // [smallest, largest]; one end is as measured, the other with growthFactor.
      // Report these instead of the single numbers above.
      range: {
        windowTotalTib: [round2(hotWindowBytes / TIB), round2(hotWindowBytes * f / TIB)],
        headroomPct: [headroom(hotWindowBytes * f + telemetryOnDiskBytes), headroom(hotWindowBytes + telemetryOnDiskBytes)],
        yearsUntilHotVolumeFull: [horizon, yearsUntilHotFull],
      },
      warning,
    },
  };
}

module.exports = { DEFAULTS, RANGES, ROW_SIZE_SOURCE, estimateCapacity };
