//! Who is at the other end of a local connection?
//!
//! The page only listens on this PC, but on Windows that includes containers: Docker Desktop passes what
//! they send to host.docker.internal on to this PC's own ports, and Podman can do the same. Such a
//! request looks exactly like one from a browser. Without a sign-in, any container could then control
//! all others. What gives it away is the program that holds the other end of the connection.
//!
//! Docker on Linux does not let containers reach these ports, except with "--network host". On a Mac
//! this check is not made, so there a sign-in is what keeps containers out.

use std::net::SocketAddr;

/// Programs that carry the traffic of containers and virtual machines.
#[cfg(any(windows, test))]
const RELAYS: &[&str] = &["com.docker.backend", "com.docker.proxy", "com.docker.vpnkit", "vpnkit", "vpnkit-bridge", "gvproxy", "host-switch"];

#[cfg(any(windows, test))]
fn is_relay(path: &str) -> bool {
    let name = path.rsplit(['\\', '/']).next().unwrap_or_default().to_lowercase();
    RELAYS.contains(&name.strip_suffix(".exe").unwrap_or(&name))
}

/// Does this connection to our port come out of a container?
#[cfg(not(windows))]
pub async fn from_container(_peer: SocketAddr, _own: SocketAddr) -> bool {
    false
}

#[cfg(windows)]
pub async fn from_container(peer: SocketAddr, own: SocketAddr) -> bool {
    for wait in [0, 5, 25] {
        crate::util::pause(wait).await;
        match system::owner(peer, own) {
            Ok(Some(pid)) => return system::program(pid).is_none_or(|path| is_relay(&path)),
            Ok(None) => {} // not in the list yet, or gone again
            Err(()) => return false, // Windows gives no list: do not lock everybody out
        }
    }
    true // whoever asked did not wait for an answer, so nobody misses it
}

#[cfg(windows)]
mod system {
    use std::ffi::c_void;
    use std::net::SocketAddr;

    #[link(name = "iphlpapi")]
    extern "system" {
        fn GetExtendedTcpTable(table: *mut c_void, size: *mut u32, sorted: i32, family: u32, class: i32, reserved: u32) -> u32;
    }
    extern "system" {
        fn OpenProcess(access: u32, inherit: i32, pid: u32) -> *mut c_void;
        fn QueryFullProcessImageNameW(process: *mut c_void, flags: u32, name: *mut u16, size: *mut u32) -> i32;
        fn CloseHandle(handle: *mut c_void) -> i32;
        fn GetLastError() -> u32;
    }

    const TOO_SMALL: u32 = 122;
    const NO_ACCESS: u32 = 5;
    const CONNECTIONS_WITH_OWNER: i32 = 4;

    /// The process that opened this connection. None: there is no such connection (any more).
    pub fn owner(peer: SocketAddr, own: SocketAddr) -> Result<Option<u32>, ()> {
        // A row is a list of numbers: how many, and where in it the two ports and the process are.
        let (family, row, local, remote, process) = if peer.is_ipv4() { (2, 6, 2, 4, 5) } else { (23, 14, 5, 11, 13) };
        let mut table: Vec<u32> = vec![0; 4096];
        for _ in 0..8 {
            let mut size = (table.len() * 4) as u32;
            // SAFETY: the table is as large as `size` says, and only filled up to there.
            match unsafe { GetExtendedTcpTable(table.as_mut_ptr().cast(), &mut size, 0, family, CONNECTIONS_WITH_OWNER, 0) } {
                0 => {
                    let port = |n: u32| u16::from_be(n as u16);
                    let count = table[0] as usize;
                    let found = table[1..].chunks_exact(row).take(count).find(|r| port(r[local]) == peer.port() && port(r[remote]) == own.port());
                    return Ok(found.map(|r| r[process]).filter(|pid| *pid != 0));
                }
                TOO_SMALL => table = vec![0; size as usize / 4 + 1024], // some room, because it keeps growing
                _ => return Err(()),
            }
        }
        Err(())
    }

    /// Where its program is. None: it has ended. Empty: Windows does not tell, as for another user's.
    pub fn program(pid: u32) -> Option<String> {
        const ONLY_THE_NAME: u32 = 0x1000;
        // SAFETY: the handle is checked and closed; the name is at most as long as `size` says.
        unsafe {
            let process = OpenProcess(ONLY_THE_NAME, 0, pid);
            if process.is_null() {
                return (GetLastError() == NO_ACCESS).then(String::new);
            }
            let mut name = [0u16; 1024];
            let mut size = name.len() as u32;
            let ok = QueryFullProcessImageNameW(process, 0, name.as_mut_ptr(), &mut size);
            CloseHandle(process);
            Some(if ok == 0 { String::new() } else { String::from_utf16_lossy(&name[..size as usize]) })
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn relays_are_known_by_their_name() {
        assert!(is_relay(r"C:\Program Files\Docker\Docker\resources\com.docker.backend.exe") && is_relay("/usr/local/bin/gvproxy"));
        for path in [r"C:\Program Files\Google\Chrome\Application\chrome.exe", r"C:\gvproxy.exe\wharfkey.exe", ""] {
            assert!(!is_relay(path), "{path}");
        }
    }

    #[tokio::test]
    async fn a_program_on_this_pc_may_connect() {
        for place in ["127.0.0.1:0", "[::1]:0"] {
            let Ok(listener) = tokio::net::TcpListener::bind(place).await else { continue }; // no IPv6 here
            let own = listener.local_addr().unwrap();
            let _client = tokio::net::TcpStream::connect(own).await.unwrap();
            let (_server, peer) = listener.accept().await.unwrap();
            #[cfg(windows)]
            assert_eq!(system::owner(peer, own), Ok(Some(std::process::id())));
            assert!(!from_container(peer, own).await, "{place}");
        }
    }

    #[cfg(windows)]
    #[tokio::test]
    async fn one_that_is_gone_before_it_can_be_checked_is_not_trusted() {
        assert!(from_container("127.0.0.1:1".parse().unwrap(), "127.0.0.1:2".parse().unwrap()).await);
    }
}
