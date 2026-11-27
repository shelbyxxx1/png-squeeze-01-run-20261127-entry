import { readFileSync, writeFileSync, readdirSync, mkdirSync, copyFileSync } from 'node:fs';
import { join } from 'node:path';
import { inflateSync, deflateSync } from 'node:zlib';

const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const crcTable = new Uint32Array(256);
for (let value = 0; value < 256; value++) {
  let remainder = value;
  for (let bit = 0; bit < 8; bit++) remainder = (remainder >>> 1) ^ ((remainder & 1) ? 0xedb88320 : 0);
  crcTable[value] = remainder;
}

function checksum(bytes, start, end) {
  let remainder = 0xffffffff;
  for (let offset = start; offset < end; offset++) remainder = crcTable[(remainder ^ bytes[offset]) & 255] ^ (remainder >>> 8);
  return (remainder ^ 0xffffffff) >>> 0;
}

function predictor(left, above, diagonal) {
  const delta = left + above - diagonal;
  const fromLeft = Math.abs(delta - left);
  const fromAbove = Math.abs(delta - above);
  const fromDiagonal = Math.abs(delta - diagonal);
  return fromLeft <= fromAbove && fromLeft <= fromDiagonal ? left : fromAbove <= fromDiagonal ? above : diagonal;
}

function decode(bytes) {
  if (!bytes.subarray(0, 8).equals(signature)) throw new Error('PNG signature');
  let width = 0;
  let height = 0;
  let colourType = -1;
  let palette = null;
  let transparency = null;
  const payloads = [];
  for (let offset = 8; offset + 12 <= bytes.length;) {
    const size = bytes.readUInt32BE(offset);
    const end = offset + 8 + size;
    if (end + 4 > bytes.length || checksum(bytes, offset + 4, end) !== bytes.readUInt32BE(end)) throw new Error('PNG chunk');
    const kind = bytes.toString('ascii', offset + 4, offset + 8);
    const content = bytes.subarray(offset + 8, end);
    if (kind === 'IHDR') {
      width = content.readUInt32BE(0);
      height = content.readUInt32BE(4);
      colourType = content[9];
      if (content.length !== 13 || content[8] !== 8 || content[10] || content[11] || content[12]) throw new Error('PNG format');
    } else if (kind === 'PLTE') palette = content;
    else if (kind === 'tRNS') transparency = content;
    else if (kind === 'IDAT') payloads.push(content);
    else if (kind === 'IEND') break;
    offset = end + 4;
  }
  if (width !== 1280 || height !== 720) throw new Error('PNG dimensions');
  const channels = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }[colourType];
  if (!channels) throw new Error('PNG colour type');
  const stride = width * channels;
  const raw = inflateSync(Buffer.concat(payloads), { maxOutputLength: height * (stride + 1) + 1 });
  if (raw.length !== height * (stride + 1)) throw new Error('PNG scanlines');
  const samples = Buffer.alloc(height * stride);
  for (let row = 0; row < height; row++) {
    const filter = raw[row * (stride + 1)];
    if (filter > 4) throw new Error('PNG filter');
    if (filter === 0) {
      const source = row * (stride + 1) + 1;
      raw.copy(samples, row * stride, source, source + stride);
      continue;
    }
    for (let column = 0; column < stride; column++) {
      const offset = row * stride + column;
      const left = column >= channels ? samples[offset - channels] : 0;
      const above = row > 0 ? samples[offset - stride] : 0;
      const diagonal = row > 0 && column >= channels ? samples[offset - stride - channels] : 0;
      const prediction = filter === 0 ? 0 : filter === 1 ? left : filter === 2 ? above : filter === 3 ? (left + above) >>> 1 : predictor(left, above, diagonal);
      samples[offset] = raw[row * (stride + 1) + 1 + column] + prediction;
    }
  }
  if (colourType === 6) return samples;
  const rgba = Buffer.alloc(width * height * 4);
  for (let pixel = 0; pixel < width * height; pixel++) {
    const source = pixel * channels;
    const target = pixel * 4;
    if (colourType === 3) {
      const entry = samples[source];
      if (!palette || entry * 3 + 2 >= palette.length) throw new Error('PNG palette');
      rgba[target] = palette[entry * 3];
      rgba[target + 1] = palette[entry * 3 + 1];
      rgba[target + 2] = palette[entry * 3 + 2];
      rgba[target + 3] = transparency && entry < transparency.length ? transparency[entry] : 255;
    } else if (colourType === 0 || colourType === 4) {
      rgba[target] = rgba[target + 1] = rgba[target + 2] = samples[source];
      rgba[target + 3] = colourType === 4 ? samples[source + 1] : transparency && samples[source] === transparency.readUInt16BE(0) ? 0 : 255;
    } else {
      rgba[target] = samples[source];
      rgba[target + 1] = samples[source + 1];
      rgba[target + 2] = samples[source + 2];
      rgba[target + 3] = transparency && samples[source] === transparency.readUInt16BE(0) && samples[source + 1] === transparency.readUInt16BE(2) && samples[source + 2] === transparency.readUInt16BE(4) ? 0 : 255;
    }
  }
  return rgba;
}

function reduce(rgba) {
  const colours = new Map();
  let opaque = true;
  let grey = true;
  let many = false;
  for (let offset = 0; offset < rgba.length; offset += 4) {
    if (rgba[offset + 3] !== 255) opaque = false;
    if (rgba[offset] !== rgba[offset + 1] || rgba[offset] !== rgba[offset + 2]) grey = false;
    if (!many) {
      const key = rgba.readUInt32BE(offset);
      const known = colours.get(key);
      if (known) known.count++;
      else if (colours.size === 256) many = true;
      else colours.set(key, { key, count: 1, index: colours.size });
    }
  }
  if (!many) {
    const entries = [...colours.values()];
    const palette = Buffer.alloc(entries.length * 3);
    const transparency = opaque ? null : Buffer.alloc(entries.length);
    entries.forEach((entry, index) => {
      palette[index * 3] = entry.key >>> 24;
      palette[index * 3 + 1] = entry.key >>> 16;
      palette[index * 3 + 2] = entry.key >>> 8;
      if (transparency) transparency[index] = entry.key & 255;
    });
    const samples = Buffer.alloc(rgba.length >>> 2);
    for (let pixel = 0; pixel < samples.length; pixel++) samples[pixel] = colours.get(rgba.readUInt32BE(pixel * 4)).index;
    return { type: 3, channels: 1, samples, palette, transparency, grey, counts: entries.map(entry => entry.count) };
  }
  const type = grey ? opaque ? 0 : 4 : opaque ? 2 : 6;
  const channels = { 0: 1, 2: 3, 4: 2, 6: 4 }[type];
  const samples = channels === 4 ? rgba : Buffer.alloc((rgba.length >>> 2) * channels);
  if (channels !== 4) {
    for (let pixel = 0; pixel < rgba.length / 4; pixel++) {
      samples[pixel * channels] = rgba[pixel * 4];
      if (channels === 2) samples[pixel * channels + 1] = rgba[pixel * 4 + 3];
      else if (channels === 3) {
        samples[pixel * channels + 1] = rgba[pixel * 4 + 1];
        samples[pixel * channels + 2] = rgba[pixel * 4 + 2];
      }
    }
  }
  return { type, channels, samples, palette: null, transparency: null };
}

function filterCandidates(samples, channels) {
  const stride = 1280 * channels;
  const sumChoice = Buffer.alloc(720 * (stride + 1));
  const entropyChoice = Buffer.alloc(sumChoice.length);
  const pairChoice = Buffer.alloc(sumChoice.length);
  const unfilteredChoice = Buffer.alloc(sumChoice.length);
  const variants = Array.from({ length: 5 }, () => Buffer.alloc(stride + 1));
  const histogram = new Uint32Array(256);
  const pairSeen = new Uint32Array(65536);
  const entropy = new Float64Array(stride + 1);
  for (let count = 1; count <= stride; count++) entropy[count] = count * Math.log2(count);
  for (let row = 0; row < 720; row++) {
    let minimumSum = Infinity;
    let minimumEntropy = Infinity;
    let minimumPairs = Infinity;
    let sumFilter = 0;
    let entropyFilter = 0;
    let pairFilter = 0;
    const source = row * stride;
    for (let filter = 0; filter < 5; filter++) {
      const trial = variants[filter];
      trial[0] = filter;
      histogram.fill(0);
      let signedSum = 0;
      let pairs = 0;
      const stamp = row * 5 + filter + 1;
      for (let column = 0; column < stride; column++) {
        const left = column >= channels ? samples[source + column - channels] : 0;
        const above = row > 0 ? samples[source + column - stride] : 0;
        const diagonal = row > 0 && column >= channels ? samples[source + column - stride - channels] : 0;
        const prediction = filter === 0 ? 0 : filter === 1 ? left : filter === 2 ? above : filter === 3 ? (left + above) >>> 1 : predictor(left, above, diagonal);
        const value = (samples[source + column] - prediction) & 255;
        trial[column + 1] = value;
        signedSum += value < 128 ? value : 256 - value;
        histogram[value]++;
        if (column > 0) {
          const pair = trial[column] * 256 + value;
          if (pairSeen[pair] !== stamp) {
            pairSeen[pair] = stamp;
            pairs++;
          }
        }
      }
      let entropyCost = 0;
      for (let value = 0; value < 256; value++) entropyCost -= entropy[histogram[value]];
      if (signedSum < minimumSum) {
        minimumSum = signedSum;
        sumFilter = filter;
      }
      if (entropyCost < minimumEntropy) {
        minimumEntropy = entropyCost;
        entropyFilter = filter;
      }
      if (pairs < minimumPairs) {
        minimumPairs = pairs;
        pairFilter = filter;
      }
    }
    variants[sumFilter].copy(sumChoice, row * (stride + 1));
    variants[entropyFilter].copy(entropyChoice, row * (stride + 1));
    variants[pairFilter].copy(pairChoice, row * (stride + 1));
    variants[0].copy(unfilteredChoice, row * (stride + 1));
  }
  const candidates = [sumChoice];
  if (!sumChoice.equals(entropyChoice)) candidates.push(entropyChoice);
  for (const candidate of [pairChoice, unfilteredChoice]) {
    if (!candidates.some(previous => previous.equals(candidate))) candidates.push(candidate);
  }
  return candidates;
}

function paletteAlternatives(form) {
  if (form.type !== 3) return [form];
  const forms = [form];
  const count = form.palette.length / 3;
  const entries = Array.from({ length: count }, (_, index) => index);
  const brightness = index => form.palette[index * 3] * 299 + form.palette[index * 3 + 1] * 587 + form.palette[index * 3 + 2] * 114;
  const orders = [entries.slice().sort((first, second) => brightness(first) - brightness(second) || first - second)];
  if (!form.grey) orders.unshift(entries.slice().sort((first, second) => form.counts[second] - form.counts[first] || first - second));
  for (const order of orders) {
    if (order.every((entry, index) => entry === index)) continue;
    const palette = Buffer.alloc(form.palette.length);
    const transparency = form.transparency ? Buffer.alloc(count) : null;
    const mapping = new Uint8Array(count);
    for (let index = 0; index < count; index++) {
      const entry = order[index];
      form.palette.copy(palette, index * 3, entry * 3, entry * 3 + 3);
      if (transparency) transparency[index] = form.transparency[entry];
      mapping[entry] = index;
    }
    const samples = Buffer.alloc(form.samples.length);
    for (let offset = 0; offset < samples.length; offset++) samples[offset] = mapping[form.samples[offset]];
    forms.push({ ...form, palette, transparency, samples });
  }
  return forms;
}

const lengthBase = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const lengthExtra = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const distanceBase = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const distanceExtra = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];
const lengthSymbol = new Uint16Array(259);
const distanceSymbol = new Uint8Array(32769);
const rangeLog = new Uint8Array(259);
for (let symbol = 0; symbol < 29; symbol++) {
  const end = symbol === 28 ? 258 : lengthBase[symbol + 1] - 1;
  for (let length = lengthBase[symbol]; length <= end; length++) lengthSymbol[length] = symbol + 257;
}
for (let symbol = 0; symbol < 30; symbol++) {
  const end = symbol === 29 ? 32768 : distanceBase[symbol + 1] - 1;
  for (let distance = distanceBase[symbol]; distance <= end; distance++) distanceSymbol[distance] = symbol;
}
for (let length = 2; length <= 258; length++) rangeLog[length] = rangeLog[length >>> 1] + 1;

function huffmanLengths(frequencies, limit) {
  let serial = 0;
  const leaves = [];
  for (let symbol = 0; symbol < frequencies.length; symbol++) {
    if (frequencies[symbol]) leaves.push({ weight: frequencies[symbol], symbol, serial: serial++, left: null, right: null });
  }
  if (leaves.length < 2) {
    const symbol = leaves.length && leaves[0].symbol === 0 ? 1 : 0;
    leaves.push({ weight: 1, symbol, serial: serial++, left: null, right: null });
    if (leaves.length < 2) leaves.push({ weight: 1, symbol: 1, serial: serial++, left: null, right: null });
  }
  const order = (first, second) => first.weight - second.weight || first.serial - second.serial;
  leaves.sort(order);
  let previous = leaves;
  const needed = leaves.length * 2 - 2;
  for (let depth = 1; depth < limit; depth++) {
    const packages = [];
    for (let index = 0; index + 1 < previous.length; index += 2) {
      packages.push({ weight: previous[index].weight + previous[index + 1].weight, symbol: -1, serial: serial++, left: previous[index], right: previous[index + 1] });
    }
    const merged = [];
    let leafIndex = 0;
    let packageIndex = 0;
    while (merged.length < needed && (leafIndex < leaves.length || packageIndex < packages.length)) {
      if (packageIndex === packages.length || (leafIndex < leaves.length && order(leaves[leafIndex], packages[packageIndex]) <= 0)) merged.push(leaves[leafIndex++]);
      else merged.push(packages[packageIndex++]);
    }
    previous = merged;
  }
  const lengths = new Uint8Array(frequencies.length);
  const stack = previous.slice(0, needed);
  while (stack.length) {
    const item = stack.pop();
    if (item.symbol >= 0) lengths[item.symbol]++;
    else stack.push(item.left, item.right);
  }
  return lengths;
}

function canonicalCodes(lengths) {
  const counts = new Uint16Array(16);
  const next = new Uint16Array(16);
  const codes = new Uint16Array(lengths.length);
  for (const length of lengths) if (length) counts[length]++;
  let code = 0;
  for (let length = 1; length <= 15; length++) {
    code = (code + counts[length - 1]) * 2;
    next[length] = code;
  }
  for (let symbol = 0; symbol < lengths.length; symbol++) {
    const length = lengths[symbol];
    let forward = next[length]++;
    let reversed = 0;
    for (let bit = 0; bit < length; bit++) {
      reversed = reversed * 2 + (forward & 1);
      forward >>>= 1;
    }
    codes[symbol] = reversed;
  }
  return codes;
}

class BitWriter {
  bytes;
  offset = 2;
  pending = 0;
  bits = 0;
  constructor(capacity) {
    this.bytes = Buffer.alloc(capacity);
    this.bytes[0] = 0x78;
    this.bytes[1] = 0x9c;
  }
  write(value, count) {
    this.pending |= value << this.bits;
    this.bits += count;
    while (this.bits >= 8) {
      this.bytes[this.offset++] = this.pending & 255;
      this.pending >>>= 8;
      this.bits -= 8;
    }
  }
  finish(raw) {
    if (this.bits) this.bytes[this.offset++] = this.pending & 255;
    let first = 1;
    let second = 0;
    for (let start = 0; start < raw.length; start += 4096) {
      const end = Math.min(raw.length, start + 4096);
      for (let offset = start; offset < end; offset++) {
        first += raw[offset];
        second += first;
      }
      first %= 65521;
      second %= 65521;
    }
    this.bytes.writeUInt32BE(((second << 16) | first) >>> 0, this.offset);
    return this.bytes.subarray(0, this.offset + 4);
  }
}

function findMatches(raw, start, end, head, previous, run, chainLimit, longHead, longPrevious) {
  const offsets = new Uint32Array(end - start + 1);
  let records = new Uint32Array((end - start) * 2 + 128);
  let used = 0;
  const lastPosition = new Int32Array(32769);
  lastPosition.fill(-2);
  const lastEnd = new Int32Array(32769);
  for (let position = start; position < end; position++) {
    offsets[position - start] = used;
    if (position + 2 >= raw.length) continue;
    const hash = ((raw[position] * 251 + raw[position + 1]) * 251 + raw[position + 2]) & 65535;
    const nearest = head[hash];
    previous[position & 32767] = nearest;
    head[hash] = position;
    let extended = -1;
    if (position + 7 < raw.length) {
      const firstWord = (raw[position] << 24) | (raw[position + 1] << 16) | (raw[position + 2] << 8) | raw[position + 3];
      const secondWord = (raw[position + 4] << 24) | (raw[position + 5] << 16) | (raw[position + 6] << 8) | raw[position + 7];
      const longHash = (Math.imul(firstWord, 0x9e3779b1) ^ Math.imul(secondWord, 0x85ebca77)) >>> 14;
      extended = longHead[longHash];
      longPrevious[position & 32767] = extended;
      longHead[longHash] = position;
    }
    const maximum = Math.min(258, end - position);
    const earliest = Math.max(0, position - 32768);
    let longest = 2;
    for (let phase = 0; phase < 2 && maximum > longest; phase++) {
      let candidate = phase === 0 ? nearest : extended;
      const links = phase === 0 ? previous : longPrevious;
      const limit = phase === 0 ? 12 : chainLimit;
      let visits = 0;
      while (candidate >= earliest && candidate < position && visits++ < limit && maximum > longest) {
        if (raw[candidate + longest] === raw[position + longest] && raw[candidate] === raw[position] && raw[candidate + 1] === raw[position + 1] && raw[candidate + 2] === raw[position + 2]) {
          const distance = position - candidate;
          let length = 3;
          if (lastPosition[distance] === position - 1) length = Math.max(length, Math.min(maximum, lastEnd[distance] - position));
          length = Math.max(length, Math.min(maximum, run[position], run[candidate]));
          while (length + 4 <= maximum && raw[position + length] === raw[candidate + length] && raw[position + length + 1] === raw[candidate + length + 1] && raw[position + length + 2] === raw[candidate + length + 2] && raw[position + length + 3] === raw[candidate + length + 3]) length += 4;
          while (length < maximum && raw[position + length] === raw[candidate + length]) length++;
          lastPosition[distance] = position;
          lastEnd[distance] = position + length;
          if (length > longest) {
            if (used === records.length) {
              const larger = new Uint32Array(records.length * 2);
              larger.set(records);
              records = larger;
            }
            records[used++] = (distance << 9) | length;
            longest = length;
          }
        }
        if (position - candidate === 32768) break;
        candidate = links[candidate & 32767];
      }
    }
  }
  offsets[end - start] = used;
  return { offsets, records };
}

function parseBlock(raw, start, end, matches, literalCosts, distanceCosts) {
  const size = end - start;
  const stride = 512;
  const minima = new Uint32Array(stride * 9);
  minima.fill(0xffffffff);
  for (let level = 0; level < 9; level++) minima[level * stride + (size & 511)] = size & 511;
  const lengths = new Uint16Array(size);
  const distances = new Uint16Array(size);
  const groupStarts = [];
  const groupEnds = [];
  const groupCosts = [];
  const lengthPrice = new Uint8Array(259);
  let minimumLengthPrice = 255;
  for (let length = 3; length <= 258; length++) {
    const symbol = lengthSymbol[length];
    const cost = (literalCosts[symbol] || 15) + lengthExtra[symbol - 257];
    lengthPrice[length] = cost;
    minimumLengthPrice = Math.min(minimumLengthPrice, cost);
    const last = groupCosts.length - 1;
    if (last >= 0 && groupCosts[last] === cost) groupEnds[last] = length;
    else {
      groupStarts.push(length);
      groupEnds.push(length);
      groupCosts.push(cost);
    }
  }
  const distancePrice = new Uint8Array(32769);
  for (let distance = 1; distance <= 32768; distance++) {
    const symbol = distanceSymbol[distance];
    distancePrice[distance] = (distanceCosts[symbol] || 15) + distanceExtra[symbol];
  }
  for (let position = size - 1; position >= 0; position--) {
    let bestCost = (minima[(position + 1) & 511] >>> 9) + (literalCosts[raw[start + position]] || 15);
    let bestLength = 1;
    let bestDistance = 0;
    let cheapestDistance = 0;
    let cheapestPrice = 255;
    let group = groupCosts.length - 1;
    const first = matches.offsets[position];
    for (let record = matches.offsets[position + 1] - 1; record >= first; record--) {
      const match = matches.records[record];
      const distance = match >>> 9;
      const price = distancePrice[distance];
      if (price < cheapestPrice) {
        cheapestPrice = price;
        cheapestDistance = distance;
      }
      const low = record === first ? 3 : (matches.records[record - 1] & 511) + 1;
      const high = match & 511;
      if (high >= 32 && lengthPrice[high] === minimumLengthPrice) {
        const fullCost = (minima[(position + high) & 511] >>> 9) + lengthPrice[high] + cheapestPrice;
        if (fullCost < bestCost) {
          bestCost = fullCost;
          bestLength = high;
          bestDistance = cheapestDistance;
        }
        const level = rangeLog[high - low + 1];
        const base = level * stride;
        const left = minima[base + ((position + low) & 511)];
        const right = minima[base + ((position + high + 1 - (1 << level)) & 511)];
        if (((Math.min(left, right) >>> 9) + minimumLengthPrice + cheapestPrice) >= bestCost) continue;
      }
      while (group >= 0 && groupStarts[group] > high) group--;
      let current = group;
      while (current >= 0 && groupEnds[current] >= low) {
        const from = Math.max(low, groupStarts[current]);
        const through = Math.min(high, groupEnds[current]);
        const level = rangeLog[through - from + 1];
        const base = level * stride;
        const left = minima[base + ((position + from) & 511)];
        const right = minima[base + ((position + through + 1 - (1 << level)) & 511)];
        const packed = left < right ? left : right;
        const cost = (packed >>> 9) + groupCosts[current] + cheapestPrice;
        if (cost < bestCost) {
          bestCost = cost;
          let target = (position & ~511) + (packed & 511);
          if (target <= position) target += 512;
          bestLength = target - position;
          bestDistance = cheapestDistance;
        }
        current--;
      }
      group = Math.max(0, current + 1);
    }
    lengths[position] = bestLength;
    distances[position] = bestDistance;
    minima[position & 511] = bestCost * 512 + (position & 511);
    for (let level = 1, half = 1; level < 9; level++, half *= 2) {
      const base = (level - 1) * stride;
      const left = minima[base + (position & 511)];
      const right = minima[base + ((position + half) & 511)];
      minima[base + stride + (position & 511)] = left < right ? left : right;
    }
  }
  const literalFrequency = new Uint32Array(286);
  const distanceFrequency = new Uint32Array(30);
  literalFrequency[256] = 1;
  for (let position = 0; position < size;) {
    const length = lengths[position];
    if (length === 1) literalFrequency[raw[start + position]]++;
    else {
      literalFrequency[lengthSymbol[length]]++;
      distanceFrequency[distanceSymbol[distances[position]]]++;
    }
    position += length;
  }
  return { lengths, distances, literalFrequency, distanceFrequency };
}

function treeRuns(lengths) {
  const runs = [];
  for (let offset = 0; offset < lengths.length;) {
    const value = lengths[offset];
    let count = 1;
    while (offset + count < lengths.length && lengths[offset + count] === value) count++;
    offset += count;
    if (value === 0) {
      while (count >= 11) {
        const amount = Math.min(138, count);
        runs.push([18, amount - 11, 7]);
        count -= amount;
      }
      if (count >= 3) {
        runs.push([17, count - 3, 3]);
        count = 0;
      }
    } else {
      runs.push([value, 0, 0]);
      count--;
      while (count >= 3) {
        const amount = Math.min(6, count);
        runs.push([16, amount - 3, 2]);
        count -= amount;
      }
    }
    while (count-- > 0) runs.push([value, 0, 0]);
  }
  return runs;
}

function describeBlock(parsed, literalLengths, distanceLengths) {
  let literalCount = 286;
  let distanceCount = 30;
  while (literalCount > 257 && !literalLengths[literalCount - 1]) literalCount--;
  while (distanceCount > 1 && !distanceLengths[distanceCount - 1]) distanceCount--;
  const combined = new Uint8Array(literalCount + distanceCount);
  combined.set(literalLengths.subarray(0, literalCount));
  combined.set(distanceLengths.subarray(0, distanceCount), literalCount);
  const runs = treeRuns(combined);
  const codeFrequency = new Uint32Array(19);
  for (const run of runs) codeFrequency[run[0]]++;
  const codeLengths = huffmanLengths(codeFrequency, 7);
  const permutation = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];
  let codeCount = 19;
  while (codeCount > 4 && !codeLengths[permutation[codeCount - 1]]) codeCount--;
  let bitLength = 17 + 3 * codeCount;
  for (const run of runs) bitLength += codeLengths[run[0]] + run[2];
  for (let symbol = 0; symbol < 286; symbol++) bitLength += parsed.literalFrequency[symbol] * (literalLengths[symbol] + (symbol >= 257 ? lengthExtra[symbol - 257] : 0));
  for (let symbol = 0; symbol < 30; symbol++) bitLength += parsed.distanceFrequency[symbol] * (distanceLengths[symbol] + distanceExtra[symbol]);
  return { literalCount, distanceCount, codeCount, permutation, runs, codeLengths, bitLength };
}

function writeBlock(writer, raw, start, end, parsed, literalLengths, distanceLengths, final, description) {
  const literalCodes = canonicalCodes(literalLengths);
  const distanceCodes = canonicalCodes(distanceLengths);
  const { literalCount, distanceCount, codeCount, permutation, runs, codeLengths } = description;
  const codeCodes = canonicalCodes(codeLengths);
  writer.write(final ? 5 : 4, 3);
  writer.write(literalCount - 257, 5);
  writer.write(distanceCount - 1, 5);
  writer.write(codeCount - 4, 4);
  for (let index = 0; index < codeCount; index++) writer.write(codeLengths[permutation[index]], 3);
  for (const run of runs) {
    writer.write(codeCodes[run[0]], codeLengths[run[0]]);
    writer.write(run[1], run[2]);
  }
  for (let position = 0; position < end - start;) {
    const length = parsed.lengths[position];
    if (length === 1) {
      const symbol = raw[start + position];
      writer.write(literalCodes[symbol], literalLengths[symbol]);
    } else {
      const symbol = lengthSymbol[length];
      writer.write(literalCodes[symbol], literalLengths[symbol]);
      writer.write(length - lengthBase[symbol - 257], lengthExtra[symbol - 257]);
      const distance = parsed.distances[position];
      const distanceCode = distanceSymbol[distance];
      writer.write(distanceCodes[distanceCode], distanceLengths[distanceCode]);
      writer.write(distance - distanceBase[distanceCode], distanceExtra[distanceCode]);
    }
    position += length;
  }
  writer.write(literalCodes[256], literalLengths[256]);
}

function originalDeflate(raw) {
  const writer = new BitWriter(raw.length * 2 + 65536);
  const head = new Int32Array(65536);
  head.fill(-1);
  const previous = new Int32Array(32768);
  previous.fill(-1);
  const longHead = new Int32Array(262144);
  longHead.fill(-1);
  const longPrevious = new Int32Array(32768);
  longPrevious.fill(-1);
  const run = new Uint16Array(raw.length);
  for (let position = raw.length - 1; position >= 0; position--) run[position] = position + 1 < raw.length && raw[position] === raw[position + 1] ? Math.min(258, run[position + 1] + 1) : 1;
  const chainLimit = raw.length > 2000000 ? 64 : 128;
  const blockSize = 100000;
  for (let start = 0; start < raw.length; start += blockSize) {
    const end = Math.min(raw.length, start + blockSize);
    const matches = findMatches(raw, start, end, head, previous, run, chainLimit, longHead, longPrevious);
    let literalLengths = new Uint8Array(286);
    for (let symbol = 0; symbol < 286; symbol++) literalLengths[symbol] = symbol < 144 ? 8 : symbol < 256 ? 9 : symbol < 280 ? 7 : 8;
    let distanceLengths = new Uint8Array(30).fill(5);
    let parsed;
    let best = null;
    for (let iteration = 0; iteration < 2; iteration++) {
      parsed = parseBlock(raw, start, end, matches, literalLengths, distanceLengths);
      literalLengths = huffmanLengths(parsed.literalFrequency, 15);
      distanceLengths = huffmanLengths(parsed.distanceFrequency, 15);
      const description = describeBlock(parsed, literalLengths, distanceLengths);
      if (!best || description.bitLength < best.description.bitLength) best = { parsed, literalLengths, distanceLengths, description };
    }
    writeBlock(writer, raw, start, end, best.parsed, best.literalLengths, best.distanceLengths, end === raw.length, best.description);
  }
  return writer.finish(raw);
}

function chunk(kind, content) {
  const result = Buffer.alloc(content.length + 12);
  result.writeUInt32BE(content.length, 0);
  result.write(kind, 4, 4, 'ascii');
  content.copy(result, 8);
  result.writeUInt32BE(checksum(result, 4, result.length - 4), result.length - 4);
  return result;
}

function encode(form, stream) {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(1280, 0);
  header.writeUInt32BE(720, 4);
  header[8] = 8;
  header[9] = form.type;
  const parts = [signature, chunk('IHDR', header)];
  if (form.palette) parts.push(chunk('PLTE', form.palette));
  if (form.transparency) parts.push(chunk('tRNS', form.transparency));
  parts.push(chunk('IDAT', stream), chunk('IEND', Buffer.alloc(0)));
  return Buffer.concat(parts);
}

const inputDirectory = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const outputDirectory = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
for (const identifier of readdirSync(inputDirectory).sort()) {
  const source = join(inputDirectory, identifier, 'image.png');
  const targetDirectory = join(outputDirectory, identifier);
  mkdirSync(targetDirectory, { recursive: true });
  const target = join(targetDirectory, 'image.png');
  try {
    const form = reduce(decode(readFileSync(source)));
    let best = null;
    for (const alternative of paletteAlternatives(form)) {
      for (const filtered of filterCandidates(alternative.samples, alternative.channels)) {
        const standard = deflateSync(filtered, { level: 6 });
        const candidate = { form: alternative, raw: filtered, stream: standard };
        if (!best || standard.length < best.stream.length) best = candidate;
      }
    }
    best.stream = deflateSync(best.raw, { level: 9 });
    const custom = originalDeflate(best.raw);
    if (!inflateSync(custom).equals(best.raw)) throw new Error('DEFLATE round trip');
    if (custom.length < best.stream.length) best.stream = custom;
    writeFileSync(target, encode(best.form, best.stream));
  } catch (error) {
    console.error(identifier + ': ' + String(error));
    copyFileSync(source, target);
  }
}
