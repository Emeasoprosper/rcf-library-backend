// rcf-library-backend/src/services/safeFetch.js
// Fetches a web address someone typed in (a podcast feed, say) without
// letting it reach inside our own network:
//  - http and https only, normal ports, no user:password@ in the address
//  - the name is looked up and EVERY address it points to must be public
//    (no 127.x, 10.x, 192.168.x, 169.254.x cloud metadata, ::1, fc00::...)
//  - the connection uses the address that was checked, so a name can't
//    switch to a private address between the check and the connection
//  - each redirect is checked again the same way
//  - a time limit for the whole thing and a size limit (also after unzipping)
import http from 'node:http'
import https from 'node:https'
import dns from 'node:dns'
import net from 'node:net'
import zlib from 'node:zlib'

const ALLOWED_PORTS = new Set(['', '80', '443', '8080', '8443'])
const USER_AGENT = 'RCF-Library-Podcasts/1.0 (+podcast directory)'

export class SafeFetchError extends Error {
  constructor(message) {
    super(message)
    this.status = 422 // not 5xx: the site would think our server is down
  }
}

const blocked = new net.BlockList()
for (const [addr, bits] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16],
  ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.88.99.0', 24], ['192.168.0.0', 16],
  ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4],
]) blocked.addSubnet(addr, bits, 'ipv4')
for (const [addr, bits] of [
  ['::', 128], ['::1', 128], ['fc00::', 7], ['fe80::', 10], ['fec0::', 10], ['ff00::', 8],
  ['2001:db8::', 32], ['64:ff9b::', 96], ['64:ff9b:1::', 48], ['100::', 64], ['2002::', 16],
]) blocked.addSubnet(addr, bits, 'ipv6')

export function isPrivateAddress(address) {
  if (net.isIPv4(address)) return blocked.check(address, 'ipv4')
  if (!net.isIPv6(address)) return true
  const lower = address.toLowerCase()
  const mapped = lower.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/)
  if (mapped) return isPrivateAddress(mapped[1])
  if (lower.startsWith('::ffff:')) return true // other spellings of an IPv4 address: refuse
  return blocked.check(address, 'ipv6')
}

const blockedError = () => new SafeFetchError('That address points inside a private network, so it is not allowed.')

// Used by http(s).request instead of the normal lookup: only public addresses.
function safeLookup(hostname, options, callback) {
  const cb = typeof options === 'function' ? options : callback
  const opts = typeof options === 'object' && options ? options : {}
  dns.lookup(hostname, { all: true, verbatim: true }, (err, addresses) => {
    if (err) return cb(new SafeFetchError(`Could not find ${hostname}.`))
    if (!addresses.length || addresses.some((a) => isPrivateAddress(a.address))) return cb(blockedError())
    if (opts.all) return cb(null, addresses)
    cb(null, addresses[0].address, addresses[0].family)
  })
}

export function checkUrl(raw) {
  let url
  try {
    url = new URL(String(raw || '').trim())
  } catch {
    throw new SafeFetchError('That is not a valid web address.')
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new SafeFetchError('Only http and https addresses are allowed.')
  if (url.username || url.password) throw new SafeFetchError('Addresses with a user name or password are not allowed.')
  if (!ALLOWED_PORTS.has(url.port)) throw new SafeFetchError('That port is not allowed.')
  const host = url.hostname.replace(/^\[|\]$/g, '')
  // A typed IP address skips the name lookup, so check it here.
  if (net.isIP(host) && isPrivateAddress(host)) throw blockedError()
  if (/^(localhost|.*\.local|.*\.internal|.*\.localhost)$/i.test(host)) throw blockedError()
  return url
}

function requestOnce(url, { method, headers, maxBytes, truncate, deadline }) {
  return new Promise((resolve, reject) => {
    const left = deadline - Date.now()
    if (left <= 0) return reject(new SafeFetchError('The site took too long to answer.'))
    const client = url.protocol === 'https:' ? https : http
    let done = false
    const finish = (fn, value) => {
      if (done) return
      done = true
      clearTimeout(timer)
      fn(value)
    }
    const req = client.request(
      url,
      {
        method,
        lookup: safeLookup,
        headers: { 'User-Agent': USER_AGENT, 'Accept-Encoding': 'gzip, deflate, br', ...headers },
      },
      (res) => {
        const status = res.statusCode || 0
        if (status >= 300 && status < 400 && res.headers.location) {
          res.resume()
          return finish(resolve, { status, headers: res.headers, redirect: res.headers.location })
        }
        const declared = Number(res.headers['content-length'] || 0)
        if (declared > maxBytes && !truncate) {
          res.destroy()
          return finish(reject, new SafeFetchError('The file is too big.'))
        }
        const enc = String(res.headers['content-encoding'] || '').toLowerCase()
        const body =
          enc === 'gzip' ? res.pipe(zlib.createGunzip()) : enc === 'deflate' ? res.pipe(zlib.createInflate()) : enc === 'br' ? res.pipe(zlib.createBrotliDecompress()) : res
        const chunks = []
        let size = 0
        body.on('data', (c) => {
          size += c.length
          if (size > maxBytes) {
            res.destroy()
            body.destroy?.()
            if (truncate) {
              chunks.push(c)
              return finish(resolve, { status, headers: res.headers, buffer: Buffer.concat(chunks), truncated: true })
            }
            return finish(reject, new SafeFetchError('The file is too big.'))
          }
          chunks.push(c)
        })
        body.on('end', () => finish(resolve, { status, headers: res.headers, buffer: Buffer.concat(chunks) }))
        body.on('error', (err) => finish(reject, new SafeFetchError(`Could not read the answer (${err.code || err.message}).`)))
      }
    )
    const timer = setTimeout(() => {
      req.destroy()
      finish(reject, new SafeFetchError('The site took too long to answer.'))
    }, left)
    req.on('error', (err) => finish(reject, err instanceof SafeFetchError ? err : new SafeFetchError(`Could not reach the site (${err.code || err.message}).`)))
    req.end()
  })
}

// Returns { status, headers, buffer, url (after redirects), truncated? }.
// truncate: stop quietly at maxBytes instead of failing (for "does it play?" checks).
export async function safeFetch(rawUrl, { method = 'GET', headers = {}, maxBytes = 5 * 1024 * 1024, timeoutMs = 15000, maxRedirects = 5, truncate = false } = {}) {
  let url = checkUrl(rawUrl)
  const deadline = Date.now() + timeoutMs
  for (let hop = 0; hop <= maxRedirects; hop += 1) {
    const res = await requestOnce(url, { method, headers, maxBytes, truncate, deadline })
    if (!res.redirect) return { ...res, url: url.toString() }
    url = checkUrl(new URL(res.redirect, url).toString()) // every redirect is checked again
  }
  throw new SafeFetchError('Too many redirects.')
}

// Does this audio address answer over https with something that looks
// like audio? Downloads at most a few KB.
export async function probeAudio(rawUrl) {
  try {
    const res = await safeFetch(rawUrl, { headers: { Range: 'bytes=0-4095' }, maxBytes: 64 * 1024, timeoutMs: 12000, truncate: true, maxRedirects: 8 })
    const type = String(res.headers['content-type'] || '').toLowerCase()
    const okStatus = res.status === 200 || res.status === 206
    const okType = !type || type.startsWith('audio/') || type.includes('octet-stream') || type.includes('mpeg') || type.includes('mp4') || type.includes('ogg')
    return { ok: okStatus && okType && res.url.startsWith('https:'), finalUrl: res.url, status: res.status, type }
  } catch (err) {
    return { ok: false, error: err.message }
  }
}
