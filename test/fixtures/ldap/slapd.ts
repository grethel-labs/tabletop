// A throwaway OpenLDAP (slapd) for the sign-in tests: runs as the current user from a temp
// folder, on 127.0.0.1 with LDAPS only, a test CA and the FreeIPA-shaped seed.
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const BASE = "dc=example,dc=test";
const SLAPD_CANDIDATES = ["/usr/sbin/slapd", "/usr/libexec/slapd", "/usr/local/libexec/slapd"];
const MODULE_DIRS = [
  "/usr/lib/ldap",
  "/usr/lib/openldap",
  "/usr/lib64/openldap",
  "/usr/libexec/openldap",
  "/usr/lib/x86_64-linux-gnu/ldap",
  "/usr/lib/aarch64-linux-gnu/ldap",
];
const SCHEMA_DIRS = ["/etc/ldap/schema", "/etc/openldap/schema", "/usr/share/openldap/schema"];

export interface LdapFixture {
  url: string;
  ca: string;
  // A CA that did not sign the server certificate.
  otherCa: string;
  bindDn: string;
  bindPassword: string;
  // A service account that reads groups but not people.
  groupsOnlyDn: string;
  groupsOnlyPassword: string;
  userBase: string;
  groupBase: string;
  stop(): Promise<void>;
}

export function findSlapd(): string | undefined {
  return SLAPD_CANDIDATES.find((p) => existsSync(p));
}

function freePort(): Promise<number> {
  return new Promise((ok, fail) => {
    const s = net.createServer();
    s.once("error", fail);
    s.listen(0, "127.0.0.1", () => {
      const { port } = s.address() as net.AddressInfo;
      s.close(() => ok(port));
    });
  });
}

function reachable(port: number): Promise<boolean> {
  return new Promise((ok) => {
    const s = net.connect(port, "127.0.0.1");
    s.once("connect", () => (s.destroy(), ok(true)));
    s.once("error", () => ok(false));
  });
}

function makeCa(dir: string, name: string): { cert: string; key: string } {
  const key = resolve(dir, `${name}.key`);
  const cert = resolve(dir, `${name}.pem`);
  execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", key, "-out", cert,
    "-days", "2", "-subj", `/CN=Test CA ${name}`], { stdio: "ignore" });
  return { cert, key };
}

function makeServerCert(dir: string, ca: { cert: string; key: string }): { cert: string; key: string } {
  const key = resolve(dir, "server.key");
  const csr = resolve(dir, "server.csr");
  const cert = resolve(dir, "server.pem");
  const ext = resolve(dir, "server.ext");
  writeFileSync(ext, "subjectAltName=IP:127.0.0.1,DNS:localhost\nbasicConstraints=CA:FALSE\n");
  execFileSync("openssl", ["req", "-newkey", "rsa:2048", "-nodes", "-keyout", key, "-out", csr,
    "-subj", "/CN=localhost"], { stdio: "ignore" });
  execFileSync("openssl", ["x509", "-req", "-in", csr, "-CA", ca.cert, "-CAkey", ca.key, "-CAcreateserial",
    "-out", cert, "-days", "2", "-extfile", ext], { stdio: "ignore" });
  return { cert, key };
}

export async function startLdap(): Promise<LdapFixture> {
  const slapd = findSlapd();
  if (!slapd) throw new Error("slapd not found");
  const dir = mkdtempSync(resolve(tmpdir(), "slapd-"));
  const cleanup = (): void => rmSync(dir, { recursive: true, force: true });
  let child: ChildProcess | undefined;
  try {
    const ca = makeCa(dir, "ca");
    const other = makeCa(dir, "other");
    const server = makeServerCert(dir, ca);

    const schema = SCHEMA_DIRS.find((d) => existsSync(resolve(d, "core.schema")));
    if (!schema) throw new Error("slapd schema files not found");
    const modules = MODULE_DIRS.find((d) => existsSync(resolve(d, "back_mdb.so")));
    const data = resolve(dir, "data");
    mkdirSync(data);
    const conf = resolve(dir, "slapd.conf");
    const rdn = `uid=tabletop-reader,cn=sysaccounts,cn=etc,${BASE}`;
    writeFileSync(conf, [
      ...(modules ? [`modulepath ${modules}`, "moduleload back_mdb"] : []),
      ...["core", "cosine", "inetorgperson"].map((s) => `include ${resolve(schema, `${s}.schema`)}`),
      `pidfile ${resolve(dir, "slapd.pid")}`,
      `argsfile ${resolve(dir, "slapd.args")}`,
      `TLSCACertificateFile ${ca.cert}`,
      `TLSCertificateFile ${server.cert}`,
      `TLSCertificateKeyFile ${server.key}`,
      "database mdb",
      `suffix "${BASE}"`,
      `directory ${data}`,
      "maxsize 10485760",
      // Passwords are used to bind only; the reader sees people and groups, nobody else sees anything.
      `access to attrs=userPassword by anonymous auth by * none`,
      // The OpsTend read scope: people (entry, objectClass, uid, cn, mail) and groups (entry, objectClass, cn, member).
      `access to dn.subtree="cn=users,cn=accounts,${BASE}" attrs=entry,objectClass,uid,cn,mail by dn.exact="${rdn}" read by * none`,
      `access to dn.subtree="cn=groups,cn=accounts,${BASE}" attrs=entry,objectClass,cn,member by dn.exact="${rdn}" read by dn.exact="uid=groups-only,cn=sysaccounts,cn=etc,${BASE}" read by * none`,
      `access to * by * none`,
      "",
    ].join("\n"));
    execFileSync(resolve(dirname(slapd), "slapadd"), ["-f", conf, "-l", resolve(HERE, "seed.ldif")], { stdio: "pipe" });

    const port = await freePort();
    const proc = spawn(slapd, ["-f", conf, "-h", `ldaps://127.0.0.1:${port}`, "-d", "0"], { stdio: ["ignore", "ignore", "pipe"] });
    child = proc;
    let errTail = "";
    proc.stderr?.on("data", (d: Buffer) => {
      errTail = (errTail + d.toString()).slice(-2000);
    });
    const exited = new Promise<void>((ok) => proc.once("exit", () => ok()));
    const killNow = (): void => void proc.kill("SIGKILL");
    process.once("exit", killNow);

    const stop = async (): Promise<void> => {
      process.off("exit", killNow);
      if (proc.exitCode === null && proc.signalCode === null) {
        proc.kill("SIGTERM");
        const t = setTimeout(killNow, 3000);
        await exited;
        clearTimeout(t);
      }
      cleanup();
    };

    for (let i = 0; i < 100; i++) {
      if (proc.exitCode !== null) throw new Error(`slapd exited at start: ${errTail.trim().slice(-600)}`);
      if (await reachable(port)) {
        return {
          url: `ldaps://127.0.0.1:${port}`,
          ca: readFileSync(ca.cert, "utf8"),
          otherCa: readFileSync(other.cert, "utf8"),
          bindDn: rdn,
          bindPassword: "reader-test-password",
          groupsOnlyDn: `uid=groups-only,cn=sysaccounts,cn=etc,${BASE}`,
          groupsOnlyPassword: "groups-only-test-password",
          userBase: `cn=users,cn=accounts,${BASE}`,
          groupBase: `cn=groups,cn=accounts,${BASE}`,
          stop,
        };
      }
      await new Promise((r) => setTimeout(r, 50));
    }
    await stop();
    throw new Error(`slapd did not start listening: ${errTail.trim().slice(-600)}`);
  } catch (e) {
    if (child && child.exitCode === null) child.kill("SIGKILL");
    cleanup();
    throw e;
  }
}
