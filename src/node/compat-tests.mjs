// 独自Node互換層のホスト検証（第3段階で拡充）。
//
// 実行方法（リポジトリルートで、Node 22.6+の型消去を利用）:
//   node src/node/compat-tests.mjs
// streamシムとcrypto実装を実Nodeの挙動・値と突き合わせる。
// IDE内でのみ動く部分（http疑似サーバ、child_process、
// worker_threads、TS実行）はヘッドレスChrome検証で別途確認する。
import assert from 'node:assert'
import { register } from 'node:module'
import nodeCrypto from 'node:crypto'

// 拡張子なしの相対import（Vite前提）を.tsへ解決するフック
register(
  'data:text/javascript,' +
    encodeURIComponent(`
      export async function resolve(specifier, context, next) {
        if (specifier.startsWith('./') && !/\\.[a-z]+$/.test(specifier)) {
          try {
            return await next(specifier + '.ts', context)
          } catch {}
        }
        return next(specifier, context)
      }
    `)
)

const streamShim = (await import('../workers/node-stream-shim.ts')).default
const { makeCryptoModule } = await import('../workers/node-crypto.ts')

let passed = 0
function ok(name) {
  passed++
  console.log(`ok ${passed} - ${name}`)
}

// --- crypto: 実Nodeと突き合わせ ---
const crypto = makeCryptoModule(Buffer, (name) => new Error(name))
const hashAlgorithms = [
  'md5', 'sha1', 'sha224', 'sha256', 'sha384', 'sha512',
  'sha512-224', 'sha512-256', 'sha3-224', 'sha3-256', 'sha3-384', 'sha3-512'
]
const inputs = ['', 'abc', 'x'.repeat(1000), Buffer.from([0, 1, 2, 250, 255])]
for (const algorithm of hashAlgorithms) {
  for (const input of inputs) {
    const expected = nodeCrypto.createHash(algorithm).update(input).digest('hex')
    const actual = crypto.createHash(algorithm).update(input).digest('hex')
    assert.equal(actual, expected, `${algorithm} hash`)
    const expectedHmac = nodeCrypto
      .createHmac(algorithm, 'key')
      .update(input)
      .digest('hex')
    const actualHmac = crypto
      .createHmac(algorithm, 'key')
      .update(input)
      .digest('hex')
    assert.equal(actualHmac, expectedHmac, `${algorithm} hmac`)
  }
}
ok('crypto createHash/createHmac 全アルゴリズム')
assert.equal(
  crypto.pbkdf2Sync('password', 'salt', 1000, 32, 'sha256').toString('hex'),
  nodeCrypto.pbkdf2Sync('password', 'salt', 1000, 32, 'sha256').toString('hex')
)
assert.equal(
  crypto.scryptSync('password', 'salt', 32).toString('hex'),
  nodeCrypto.scryptSync('password', 'salt', 32).toString('hex')
)
assert.equal(
  Buffer.from(
    crypto.hkdfSync('sha256', 'ikm', 'salt', 'info', 32)
  ).toString('hex'),
  Buffer.from(
    nodeCrypto.hkdfSync('sha256', 'ikm', 'salt', 'info', 32)
  ).toString('hex')
)
assert.equal(crypto.timingSafeEqual(Buffer.from('aa'), Buffer.from('aa')), true)
assert.equal(crypto.timingSafeEqual(Buffer.from('aa'), Buffer.from('ab')), false)
ok('crypto pbkdf2/scrypt/hkdf/timingSafeEqual')

// HashをTransformとして使う
{
  const hash = crypto.createHash('sha256')
  const chunks = []
  hash.on('data', (d) => chunks.push(d))
  await new Promise((resolve) => {
    hash.on('end', resolve)
    hash.end('abc')
  })
  assert.equal(
    Buffer.concat(chunks).toString('hex'),
    nodeCrypto.createHash('sha256').update('abc').digest('hex')
  )
  ok('crypto Hashストリーム')
}

// --- stream: 基本動作 ---
const { Readable, Writable, Transform, PassThrough, pipeline, finished } =
  streamShim

{
  const chunks = []
  const readable = Readable.from(['a', 'b', 'c'])
  for await (const chunk of readable) chunks.push(chunk)
  assert.deepEqual(chunks, ['a', 'b', 'c'])
  ok('stream Readable.from + async iterator')
}

{
  // read(size)の分割
  const readable = new Readable({ read() {} })
  readable.push('hello world')
  readable.push(null)
  assert.equal(readable.read(5).toString(), 'hello')
  assert.equal(readable.read(3).toString(), ' wo')
  assert.equal(readable.read().toString(), 'rld')
  assert.equal(readable.read(), null)
  ok('stream read(size)分割')
}

{
  // objectMode
  const readable = new Readable({ objectMode: true, read() {} })
  readable.push({ n: 1 })
  readable.push({ n: 2 })
  readable.push(null)
  assert.deepEqual(readable.read(), { n: 1 })
  assert.deepEqual(readable.read(), { n: 2 })
  ok('stream objectMode')
}

{
  // backpressure: highWaterMark超過でwriteがfalse、drainが発火
  let release
  const writable = new Writable({
    highWaterMark: 4,
    write(chunk, _enc, cb) {
      release = cb
    }
  })
  assert.equal(writable.write('abcd'), false)
  const drained = new Promise((resolve) => writable.on('drain', resolve))
  release()
  await drained
  ok('stream backpressure/drain')
}

{
  // cork/uncork
  const written = []
  const writable = new Writable({
    write(chunk, _enc, cb) {
      written.push(chunk.toString())
      cb()
    }
  })
  writable.cork()
  writable.write('a')
  writable.write('b')
  assert.deepEqual(written, [])
  writable.uncork()
  await new Promise((resolve) => writable.end(resolve))
  assert.deepEqual(written, ['a', 'b'])
  ok('stream cork/uncork')
}

{
  // Transform + flush
  const upper = new Transform({
    transform(chunk, _enc, cb) {
      cb(null, chunk.toString().toUpperCase())
    },
    flush(cb) {
      cb(null, '!')
    }
  })
  const chunks = []
  upper.on('data', (d) => chunks.push(d.toString()))
  await new Promise((resolve) => {
    upper.on('end', resolve)
    upper.end('abc')
  })
  assert.deepEqual(chunks, ['ABC', '!'])
  ok('stream Transform/flush')
}

{
  // pipeline成功・失敗（cb一度だけ）
  const out = []
  await new Promise((resolve, reject) => {
    pipeline(
      Readable.from(['x', 'y']),
      new Transform({
        objectMode: true,
        transform(chunk, _enc, cb) {
          cb(null, chunk + chunk)
        }
      }),
      new Writable({
        objectMode: true,
        write(chunk, _enc, cb) {
          out.push(chunk)
          cb()
        }
      }),
      (err) => (err ? reject(err) : resolve())
    )
  })
  assert.deepEqual(out, ['xx', 'yy'])

  let calls = 0
  const failing = new Transform({
    transform(_chunk, _enc, cb) {
      cb(new Error('boom'))
    }
  })
  const sink = new Writable({
    write(_chunk, _enc, cb) {
      cb()
    }
  })
  const err = await new Promise((resolve) => {
    pipeline(Readable.from(['a']), failing, sink, (e) => {
      calls++
      resolve(e)
    })
  })
  assert.equal(err.message, 'boom')
  assert.equal(sink.destroyed, true)
  await new Promise((resolve) => setTimeout(resolve, 10))
  assert.equal(calls, 1)
  ok('stream pipeline成功/失敗')
}

{
  // setEncodingのマルチバイト分割
  const readable = new Readable({ read() {} })
  readable.setEncoding('utf8')
  const chunks = []
  readable.on('data', (d) => chunks.push(d))
  const bytes = Buffer.from('あいう')
  readable.push(bytes.subarray(0, 4)) // 「あ」+「い」の途中
  readable.push(bytes.subarray(4))
  readable.push(null)
  await new Promise((resolve) => readable.on('end', resolve))
  assert.equal(chunks.join(''), 'あいう')
  ok('stream setEncodingマルチバイト分割')
}

{
  // destroy/error/close
  const readable = new Readable({ read() {} })
  const events = []
  readable.on('error', (e) => events.push(`error:${e.message}`))
  readable.on('close', () => events.push('close'))
  readable.destroy(new Error('gone'))
  await new Promise((resolve) => setTimeout(resolve, 10))
  assert.deepEqual(events, ['error:gone', 'close'])
  assert.equal(readable.destroyed, true)
  ok('stream destroy/error/close')
}

{
  // finished
  const pass = new PassThrough()
  const done = new Promise((resolve, reject) => {
    finished(pass, (err) => (err ? reject(err) : resolve()))
  })
  pass.end('data')
  pass.resume()
  await done
  ok('stream finished')
}

{
  // pipeのbackpressure（destがfalseでpause、drainでresume）
  const readable = new Readable({ read() {} })
  const received = []
  let releaseWrite
  const writable = new Writable({
    highWaterMark: 1,
    write(chunk, _enc, cb) {
      received.push(chunk.toString())
      releaseWrite = cb
    }
  })
  readable.pipe(writable)
  readable.push('a')
  readable.push('b')
  assert.deepEqual(received, ['a'])
  releaseWrite()
  await new Promise((resolve) => setTimeout(resolve, 10))
  assert.deepEqual(received, ['a', 'b'])
  releaseWrite()
  readable.push(null)
  await new Promise((resolve) => writable.on('finish', resolve))
  ok('stream pipe backpressure')
}

{
  // Web Streams変換
  const web = Readable.toWeb(Readable.from(['hello']))
  const text = await new Response(web).text()
  assert.equal(text, 'hello')
  const nodeStream = Readable.fromWeb(
    new Response('world').body
  )
  const chunks = []
  for await (const chunk of nodeStream) chunks.push(Buffer.from(chunk))
  assert.equal(Buffer.concat(chunks).toString(), 'world')
  ok('stream Web Streams変換')
}

{
  // 旧式コンストラクタ呼び出し（memfs互換）
  function MyReadable(options) {
    Readable.call(this, options)
  }
  Object.setPrototypeOf(MyReadable.prototype, Readable.prototype)
  Object.setPrototypeOf(MyReadable, Readable)
  MyReadable.prototype._read = function () {
    this.push('legacy')
    this.push(null)
  }
  const chunks = []
  for await (const chunk of new MyReadable()) chunks.push(chunk.toString())
  assert.deepEqual(chunks, ['legacy'])
  ok('stream 旧式コンストラクタ呼び出し')
}

console.log(`\ncompat-tests: ${passed} passed`)
