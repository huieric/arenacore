'use strict';

/**
 * Minimal Prometheus-style metrics registry (counters, gauges, one histogram
 * family). Renders the text exposition format served at /metrics.
 */
class Metrics {
  constructor() {
    this.counters = new Map(); // key -> {name, labels, value, help}
    this.gauges = new Map();
    this.histograms = new Map(); // name -> {buckets, counts, sum, count, help}
  }

  static key(name, labels) {
    const parts = Object.entries(labels || {}).sort(([a], [b]) => a.localeCompare(b));
    return name + '{' + parts.map(([k, v]) => `${k}="${v}"`).join(',') + '}';
  }

  inc(name, labels = {}, by = 1, help = '') {
    const key = Metrics.key(name, labels);
    let entry = this.counters.get(key);
    if (!entry) {
      entry = { name, labels, value: 0, help };
      this.counters.set(key, entry);
    }
    entry.value += by;
    return entry.value;
  }

  setGauge(name, value, labels = {}, help = '') {
    const key = Metrics.key(name, labels);
    this.gauges.set(key, { name, labels, value, help });
  }

  observe(name, value, buckets, help = '') {
    let hist = this.histograms.get(name);
    if (!hist) {
      hist = { buckets, counts: new Array(buckets.length).fill(0), sum: 0, count: 0, help };
      this.histograms.set(name, hist);
    }
    hist.sum += value;
    hist.count += 1;
    for (let i = 0; i < buckets.length; i += 1) {
      if (value <= buckets[i]) hist.counts[i] += 1;
    }
  }

  counterValue(name, labels = {}) {
    const entry = this.counters.get(Metrics.key(name, labels));
    return entry ? entry.value : 0;
  }

  render() {
    const lines = [];
    const seenHelp = new Set();
    const emitHelp = (name, type, help) => {
      if (seenHelp.has(name)) return;
      seenHelp.add(name);
      if (help) lines.push(`# HELP ${name} ${help}`);
      lines.push(`# TYPE ${name} ${type}`);
    };
    const labelString = (labels) => {
      const parts = Object.entries(labels || {});
      if (parts.length === 0) return '';
      return '{' + parts.map(([k, v]) => `${k}="${String(v).replace(/"/g, '\\"')}"`).join(',') + '}';
    };

    for (const entry of this.counters.values()) {
      emitHelp(entry.name, 'counter', entry.help);
      lines.push(`${entry.name}${labelString(entry.labels)} ${entry.value}`);
    }
    for (const entry of this.gauges.values()) {
      emitHelp(entry.name, 'gauge', entry.help);
      lines.push(`${entry.name}${labelString(entry.labels)} ${entry.value}`);
    }
    for (const [name, hist] of this.histograms.entries()) {
      emitHelp(name, 'histogram', hist.help);
      hist.buckets.forEach((bucket, i) => {
        lines.push(`${name}_bucket{le="${bucket}"} ${hist.counts[i]}`);
      });
      lines.push(`${name}_bucket{le="+Inf"} ${hist.count}`);
      lines.push(`${name}_sum ${hist.sum.toFixed(3)}`);
      lines.push(`${name}_count ${hist.count}`);
    }
    return lines.join('\n') + '\n';
  }
}

const TICK_BUCKETS_MS = [0.1, 0.25, 0.5, 1, 2, 5, 10, 25, 50];

module.exports = { Metrics, TICK_BUCKETS_MS };
