import { createHash, createSign, generateKeyPairSync, randomBytes } from 'node:crypto'
import type { AuthenticationResponseJSON, RegistrationResponseJSON } from '@simplewebauthn/server'

// A software passkey for tests: an ES256 key pair that answers WebAuthn ceremonies the way a phone
// or a security key would, with "none" attestation. It only knows what the tests need.

function cbor(value: unknown): Buffer {
	if (typeof value === 'number') {
		const major = value < 0 ? 1 : 0
		const n = value < 0 ? -1 - value : value
		return head(major, n)
	}
	if (typeof value === 'string') {
		const b = Buffer.from(value, 'utf8')
		return Buffer.concat([head(3, b.length), b])
	}
	if (Buffer.isBuffer(value)) return Buffer.concat([head(2, value.length), value])
	if (value instanceof Map) {
		const parts: Buffer[] = [head(5, value.size)]
		for (const [k, v] of value) parts.push(cbor(k), cbor(v))
		return Buffer.concat(parts)
	}
	throw new Error('unsupported CBOR value')
}

function head(major: number, n: number): Buffer {
	if (n < 24) return Buffer.from([(major << 5) | n])
	if (n < 256) return Buffer.from([(major << 5) | 24, n])
	return Buffer.from([(major << 5) | 25, n >> 8, n & 0xff])
}

const b64u = (b: Buffer) => b.toString('base64url')
const sha256 = (b: Buffer | string) => createHash('sha256').update(b).digest()

export interface SoftwarePasskey {
	credentialId: string
	/** The counter the next sign-in will report. Tests set it to replay an old value. */
	nextCounter: number
	register(opts: { challenge: string; origin: string; rpId: string }): RegistrationResponseJSON
	signIn(opts: {
		challenge: string
		origin: string
		rpId: string
		counter?: number
	}): AuthenticationResponseJSON
}

export function createSoftwarePasskey(): SoftwarePasskey {
	const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' })
	const jwk = publicKey.export({ format: 'jwk' }) as { x: string; y: string }
	const credId = randomBytes(32)
	const cose = cbor(
		new Map<number, unknown>([
			[1, 2],
			[3, -7],
			[-1, 1],
			[-2, Buffer.from(jwk.x, 'base64url')],
			[-3, Buffer.from(jwk.y, 'base64url')],
		]),
	)

	const counterBytes = (n: number) => {
		const b = Buffer.alloc(4)
		b.writeUInt32BE(n)
		return b
	}
	const clientData = (type: string, challenge: string, origin: string) =>
		Buffer.from(JSON.stringify({ type, challenge, origin, crossOrigin: false }))

	const self: SoftwarePasskey = {
		credentialId: b64u(credId),
		nextCounter: 1,
		register({ challenge, origin, rpId }) {
			// flags: user present (1) + user verified (4) + attested credential data (64)
			const authData = Buffer.concat([
				sha256(rpId),
				Buffer.from([0x45]),
				counterBytes(0),
				Buffer.alloc(16),
				Buffer.from([credId.length >> 8, credId.length & 0xff]),
				credId,
				cose,
			])
			const attestationObject = cbor(
				new Map<string, unknown>([
					['fmt', 'none'],
					['attStmt', new Map()],
					['authData', authData],
				]),
			)
			return {
				id: self.credentialId,
				rawId: self.credentialId,
				type: 'public-key',
				clientExtensionResults: {},
				response: {
					clientDataJSON: b64u(clientData('webauthn.create', challenge, origin)),
					attestationObject: b64u(attestationObject),
					transports: ['internal'],
				},
			}
		},
		signIn({ challenge, origin, rpId, counter }) {
			const count = counter ?? self.nextCounter
			self.nextCounter = count + 1
			const authData = Buffer.concat([sha256(rpId), Buffer.from([0x05]), counterBytes(count)])
			const cd = clientData('webauthn.get', challenge, origin)
			const signature = createSign('sha256')
				.update(Buffer.concat([authData, sha256(cd)]))
				.sign(privateKey)
			return {
				id: self.credentialId,
				rawId: self.credentialId,
				type: 'public-key',
				clientExtensionResults: {},
				response: {
					clientDataJSON: b64u(cd),
					authenticatorData: b64u(authData),
					signature: b64u(signature),
				},
			}
		},
	}
	return self
}
