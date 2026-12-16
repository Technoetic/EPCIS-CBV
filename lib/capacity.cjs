'use strict';

// Quantitative capacity & Hot-NVMe exhaustion estimator for manufacturing traceability.
// Fixes mixed-unit (GiB vs decimal TB) headroom distortion and separately tracks
// unpartitioned cumulative tables (serialized_units + unit_genealogy + ingest_receipts) per Section 2.6.

const GIB = 1024 ** 3;
const TIB = 1024 ** 4;
const GB = 1000 ** 3;
const TB = 1000 ** 4;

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
  // Row size assumptions (bytes including 24B tuple header & alignment) and index multipliers
  unitRowBytes: 180,
  unitIdxMult: 1.4,
  opRowBytes: 236,
  receiptRowBytes: 104,
  receiptIdxMult: 0.85,
  opIdxMult: 1.1,
  genRowBytes: 140,
  genIdxMult: 1.6,
  testRowBytes: 480,
  testIdxMult: 1.5,
  telRowBytes: 96,
  telIdxMult: 0.8,
});

function round2(n) {
  return Math.round(n * 100) / 100;
}

function estimateCapacity(input = {}) {
  const cfg = { ...DEFAULTS, ...input };
  for (const key of ['lines', 'ratePerLineSec', 'hoursPerDay', 'daysPerYear', 'hotYears', 'retentionYears', 'diskDecimalTb']) {
    if (!Number.isFinite(cfg[key]) || cfg[key] <= 0) {
      throw new Error(`Invalid capacity parameter ${key}: must be a positive number`);
    }
  }
  const unitsPerDay = cfg.lines * cfg.ratePerLineSec * 3600 * cfg.hoursPerDay;

  const tables = {
    serialized_units: {
      partitioned: false,
      rowsPerDay: unitsPerDay,
      heapBytesDay: unitsPerDay * cfg.unitRowBytes,
      indexBytesDay: unitsPerDay * cfg.unitRowBytes * cfg.unitIdxMult,
    },
    unit_genealogy: {
      partitioned: false,
      rowsPerDay: unitsPerDay * cfg.partsPerUnit,
      heapBytesDay: unitsPerDay * cfg.partsPerUnit * cfg.genRowBytes,
      indexBytesDay: unitsPerDay * cfg.partsPerUnit * cfg.genRowBytes * cfg.genIdxMult,
    },
    ingest_receipts: {
      partitioned: false,
      rowsPerDay: unitsPerDay * (cfg.opsPerUnit + cfg.testsPerUnit),
      heapBytesDay: unitsPerDay * (cfg.opsPerUnit + cfg.testsPerUnit) * cfg.receiptRowBytes,
      indexBytesDay: unitsPerDay * (cfg.opsPerUnit + cfg.testsPerUnit) * cfg.receiptRowBytes * cfg.receiptIdxMult,
    },
    operation_executions: {
      partitioned: true,
      rowsPerDay: unitsPerDay * cfg.opsPerUnit,
      heapBytesDay: unitsPerDay * cfg.opsPerUnit * cfg.opRowBytes,
      indexBytesDay: unitsPerDay * cfg.opsPerUnit * cfg.opRowBytes * cfg.opIdxMult,
    },
    test_measurements: {
      partitioned: true,
      rowsPerDay: unitsPerDay * cfg.testsPerUnit,
      heapBytesDay: unitsPerDay * cfg.testsPerUnit * cfg.testRowBytes,
      indexBytesDay: unitsPerDay * cfg.testsPerUnit * cfg.testRowBytes * cfg.testIdxMult,
    },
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

  // True headroom with matching units (decimal vs binary yield the same exact ratio!)
  const hotHeadroomPct = round2(((diskBytes - hotWindowBytes) / diskBytes) * 100);

  // Cumulative Hot NVMe reality: partitioned tables stay capped at hotYears,
  // while unpartitioned serialized_units + unit_genealogy + ingest_receipts grow across all retentionYears.
  const partitionedHotBytes = dailyPartitionedTotal * cfg.daysPerYear * cfg.hotYears;
  const unpartitionedPerYearBytes = dailyUnpartitionedTotal * cfg.daysPerYear;
  const year15HotBytes = partitionedHotBytes + unpartitionedPerYearBytes * cfg.retentionYears;
  // The disk can fill during initial growth, before the hot window is full.
  const yearsUntilHotFull = diskBytes <= hotWindowBytes
    ? round2(diskBytes / yearlyTotalBytes)
    : round2((diskBytes - partitionedHotBytes) / unpartitionedPerYearBytes);

  // Cold archive: detached partitioned tables only (heap-only when retention_keep_index=false)
  const coldPartitionedHeapBytes = dailyPartitionedHeap * cfg.daysPerYear * cfg.retentionYears;
  const coldCompressedHeapBytes = coldPartitionedHeapBytes / cfg.coldCompressionRatio;

  // Optional in-cluster telemetry footprint
  let telemetryOnDiskBytes = 0;
  if (cfg.telemetryDevices > 0) {
    const telRowsDay = cfg.telemetryDevices * cfg.telemetryHz * 3600 * cfg.hoursPerDay;
    const telRawDay = telRowsDay * cfg.telRowBytes * (1 + cfg.telIdxMult);
    telemetryOnDiskBytes =
      telRawDay * cfg.telemetryHotDays + (telRawDay * cfg.telemetryColdDays) / cfg.telemetryCompressRatio;
  }

  const hotWithTelemetryPct = round2(((diskBytes - (hotWindowBytes + telemetryOnDiskBytes)) / diskBytes) * 100);

  return {
    assumptions: {
      lines: cfg.lines,
      ratePerLineSec: cfg.ratePerLineSec,
      hoursPerDay: cfg.hoursPerDay,
      daysPerYear: cfg.daysPerYear,
      unitsPerDay,
      hotYears: cfg.hotYears,
      retentionYears: cfg.retentionYears,
      diskDecimalTb: cfg.diskDecimalTb,
      diskBinaryTib: round2(diskBytes / TIB),
      coldCompressionRatio: cfg.coldCompressionRatio,
      note: 'Includes a persistent receipt per fact. Size audit, EPCIS and quarantine separately. Recalibrate with pg_relation_size() and pg_indexes_size().',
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
      telemetryTib: round2(telemetryOnDiskBytes / TIB),
      headroomWithTelemetryPct: hotWithTelemetryPct,
      year15HotWithUnpartitionedTib: round2(year15HotBytes / TIB),
      yearsUntilHotVolumeFull: yearsUntilHotFull,
      warning:
        yearsUntilHotFull !== null && yearsUntilHotFull < cfg.retentionYears
          ? `Unpartitioned growth plus hot partitions will exceed ${cfg.diskDecimalTb} TB NVMe around year ${yearsUntilHotFull}. Plan expansion or archival partitioning.`
          : null,
    },
  };
}

module.exports = { DEFAULTS, estimateCapacity };
