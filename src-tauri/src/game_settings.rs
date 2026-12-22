//! 游戏目录内的 `options.txt` / `servers.dat` 读写与 Minecraft 局域网世界发现。
//!
//! 本模块只依赖 `std` 与已有的 `serde` 派生，不引用 Tauri 或 crate 内其他模块；
//! 文件写入统一走同目录临时文件 + 原子替换，局域网与压缩编解码都可以脱离网络单独测试。

use std::{
    collections::HashSet,
    fmt,
    fs::{self, File, OpenOptions},
    io::{self, Read, Write},
    net::{Ipv4Addr, UdpSocket},
    path::Path,
    sync::atomic::{AtomicU64, Ordering},
    time::{Duration, Instant},
};

use serde::{Deserialize, Serialize};

pub const OPTIONS_FILE_NAME: &str = "options.txt";
pub const SERVERS_FILE_NAME: &str = "servers.dat";

const MAX_OPTIONS_BYTES: usize = 16 * 1024 * 1024;
const MAX_SERVERS_BYTES: usize = 32 * 1024 * 1024;

#[derive(Debug)]
pub enum GameSettingsError {
    Io(io::Error),
    InvalidOptions(String),
    InvalidNbt(String),
    InvalidGzip(String),
    InvalidServers(String),
}

impl fmt::Display for GameSettingsError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Io(error) => write!(formatter, "文件操作失败：{error}"),
            Self::InvalidOptions(message) => write!(formatter, "options.txt 无效：{message}"),
            Self::InvalidNbt(message) => write!(formatter, "NBT 数据无效：{message}"),
            Self::InvalidGzip(message) => write!(formatter, "gzip 数据无效：{message}"),
            Self::InvalidServers(message) => write!(formatter, "servers.dat 结构无效：{message}"),
        }
    }
}

impl std::error::Error for GameSettingsError {
    fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
        match self {
            Self::Io(error) => Some(error),
            _ => None,
        }
    }
}

impl From<io::Error> for GameSettingsError {
    fn from(error: io::Error) -> Self {
        Self::Io(error)
    }
}

static TEMP_FILE_SEQUENCE: AtomicU64 = AtomicU64::new(0);

fn read_file_limited(path: &Path, max_bytes: usize) -> io::Result<Vec<u8>> {
    let file = File::open(path)?;
    let mut bytes = Vec::new();
    file.take(max_bytes as u64 + 1).read_to_end(&mut bytes)?;
    if bytes.len() > max_bytes {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            format!("文件超过 {max_bytes} 字节上限"),
        ));
    }
    Ok(bytes)
}

fn atomic_write(path: &Path, bytes: &[u8]) -> io::Result<()> {
    let file_name = path
        .file_name()
        .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, "写入路径缺少文件名"))?;
    let parent = match path.parent() {
        Some(parent) if !parent.as_os_str().is_empty() => parent,
        _ => Path::new("."),
    };
    fs::create_dir_all(parent)?;

    let mut attempts = 0u32;
    let (temp_path, mut file) = loop {
        let sequence = TEMP_FILE_SEQUENCE.fetch_add(1, Ordering::Relaxed);
        let mut temp_name = std::ffi::OsString::from(".");
        temp_name.push(file_name);
        temp_name.push(format!(".{}.{}.tmp", std::process::id(), sequence));
        let candidate = parent.join(&temp_name);
        match OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&candidate)
        {
            Ok(file) => break (candidate, file),
            Err(error) if error.kind() == io::ErrorKind::AlreadyExists && attempts < 32 => {
                attempts += 1;
            }
            Err(error) => return Err(error),
        }
    };

    let written = file
        .write_all(bytes)
        .and_then(|()| file.flush())
        .and_then(|()| file.sync_all());
    drop(file);
    let result = match written {
        Ok(()) => replace_file(&temp_path, path),
        Err(error) => Err(error),
    };
    if result.is_err() {
        let _ = fs::remove_file(&temp_path);
    }
    result
}

#[cfg(target_os = "windows")]
fn replace_file(source: &Path, destination: &Path) -> io::Result<()> {
    use std::os::windows::ffi::OsStrExt;

    #[link(name = "kernel32")]
    extern "system" {
        fn MoveFileExW(existing: *const u16, replacement: *const u16, flags: u32) -> i32;
    }

    const MOVEFILE_REPLACE_EXISTING: u32 = 0x0000_0001;
    const MOVEFILE_WRITE_THROUGH: u32 = 0x0000_0008;

    // std::fs::rename 在 Windows 上不覆盖已存在的目标；先 canonicalize 得到带 \\?\ 前缀的
    // 绝对路径，既避开相对路径歧义，也兼容超过 MAX_PATH 的游戏目录。
    let source = fs::canonicalize(source)?;
    let destination_parent = match destination.parent() {
        Some(parent) if !parent.as_os_str().is_empty() => parent,
        _ => Path::new("."),
    };
    let destination_name = destination
        .file_name()
        .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, "写入路径缺少文件名"))?;
    let destination = fs::canonicalize(destination_parent)?.join(destination_name);
    let source_wide: Vec<u16> = source
        .as_os_str()
        .encode_wide()
        .chain(std::iter::once(0))
        .collect();
    let destination_wide: Vec<u16> = destination
        .as_os_str()
        .encode_wide()
        .chain(std::iter::once(0))
        .collect();
    // SAFETY: 两个路径都是以 NUL 结尾的 UTF-16 缓冲区，在调用期间保持有效。
    let replaced = unsafe {
        MoveFileExW(
            source_wide.as_ptr(),
            destination_wide.as_ptr(),
            MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH,
        )
    };
    if replaced == 0 {
        Err(io::Error::last_os_error())
    } else {
        Ok(())
    }
}

#[cfg(not(target_os = "windows"))]
fn replace_file(source: &Path, destination: &Path) -> io::Result<()> {
    fs::rename(source, destination)
}

// ---------------------------------------------------------------------------
// options.txt
// ---------------------------------------------------------------------------

/// `options.txt` 中的一条有效选项，序列化为 `{ "key": ..., "value": ... }`。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OptionEntry {
    pub key: String,
    pub value: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum OptionLine {
    Entry { key: String, value: String },
    Raw(String),
}

/// `options.txt` 的有序、无损（未知键、注释、空行、无法解析的行）表示。
///
/// 读取同时接受现代 `key:value` 与旧式 `key=value`；写出一律使用 `:`。
/// 值保持原样（含冒号、等号、首尾空格）；键读取时去掉首尾空白。
/// 同一键出现多次时以最后一行为准，[`OptionsFile::entries`] 只返回有效值。
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct OptionsFile {
    lines: Vec<OptionLine>,
}

/// 冒号分隔的键值对中，值可以包含冒号、等号与 `#`；旧式 `=` 行按最早出现的分隔符拆分。
pub fn parse_options(text: &str) -> OptionsFile {
    let text = text.strip_prefix('\u{feff}').unwrap_or(text);
    let mut lines = Vec::new();
    for raw_line in text.lines() {
        if raw_line.trim_start().starts_with('#') {
            lines.push(OptionLine::Raw(raw_line.to_string()));
            continue;
        }
        let Some(separator) = raw_line.find([':', '=']) else {
            lines.push(OptionLine::Raw(raw_line.to_string()));
            continue;
        };
        let key = raw_line[..separator].trim();
        if key.is_empty() || key.starts_with('#') {
            lines.push(OptionLine::Raw(raw_line.to_string()));
            continue;
        }
        lines.push(OptionLine::Entry {
            key: key.to_string(),
            value: raw_line[separator + 1..].to_string(),
        });
    }
    OptionsFile { lines }
}

fn validate_option_key(key: &str) -> Result<(), GameSettingsError> {
    if key.is_empty() {
        return Err(GameSettingsError::InvalidOptions("选项键不能为空".into()));
    }
    if key.trim() != key {
        return Err(GameSettingsError::InvalidOptions(format!(
            "选项键首尾不能有空白：{key:?}"
        )));
    }
    if key.starts_with('#') {
        return Err(GameSettingsError::InvalidOptions(format!(
            "选项键不能以 # 开头：{key:?}"
        )));
    }
    if let Some(character) = key
        .chars()
        .find(|character| matches!(character, ':' | '=' | '\n' | '\r' | '\0'))
    {
        return Err(GameSettingsError::InvalidOptions(format!(
            "选项键不能包含 {character:?}：{key:?}"
        )));
    }
    Ok(())
}

fn validate_option_value(value: &str) -> Result<(), GameSettingsError> {
    if let Some(character) = value
        .chars()
        .find(|character| matches!(character, '\n' | '\r' | '\0'))
    {
        return Err(GameSettingsError::InvalidOptions(format!(
            "选项值不能包含换行或 NUL 字符：{character:?}"
        )));
    }
    Ok(())
}

impl OptionsFile {
    #[allow(dead_code)]
    pub fn new() -> Self {
        Self::default()
    }

    /// 解析文本，等价于 [`parse_options`]。
    #[allow(dead_code)]
    pub fn parse(text: &str) -> Self {
        parse_options(text)
    }

    /// 序列化为标准 `key:value` 行；未知条目、注释、空行与原始行按原顺序保留。
    pub fn to_text(&self) -> String {
        let mut output = String::new();
        for line in &self.lines {
            match line {
                OptionLine::Entry { key, value } => {
                    output.push_str(key);
                    output.push(':');
                    output.push_str(value);
                }
                OptionLine::Raw(raw) => output.push_str(raw),
            }
            output.push('\n');
        }
        output
    }

    /// 读取键的当前值；同键多行时取最后一行。
    pub fn get(&self, key: &str) -> Option<&str> {
        self.lines.iter().rev().find_map(|line| match line {
            OptionLine::Entry {
                key: entry_key,
                value,
            } if entry_key == key => Some(value.as_str()),
            _ => None,
        })
    }

    #[allow(dead_code)]
    pub fn contains(&self, key: &str) -> bool {
        self.get(key).is_some()
    }

    /// 按文件中的顺序返回有效键值对；重复键只保留最后一次出现的值。
    pub fn entries(&self) -> Vec<OptionEntry> {
        let mut seen = HashSet::new();
        let mut entries = Vec::new();
        for line in self.lines.iter().rev() {
            if let OptionLine::Entry { key, value } = line {
                if seen.insert(key.as_str()) {
                    entries.push(OptionEntry {
                        key: key.clone(),
                        value: value.clone(),
                    });
                }
            }
        }
        entries.reverse();
        entries
    }

    /// 返回旧值；新键追加到文件末尾。键或值含换行等无法安全写回的内容时返回错误且不修改自身。
    #[allow(dead_code)]
    pub fn set(&mut self, key: &str, value: &str) -> Result<Option<String>, GameSettingsError> {
        validate_option_key(key)?;
        validate_option_value(value)?;
        let Some(last_index) = self.lines.iter().rposition(
            |line| matches!(line, OptionLine::Entry { key: entry_key, .. } if entry_key == key),
        ) else {
            self.lines.push(OptionLine::Entry {
                key: key.to_string(),
                value: value.to_string(),
            });
            return Ok(None);
        };

        let mut old_value = None;
        let mut index = 0usize;
        self.lines.retain_mut(|line| {
            let keep = if index == last_index {
                if let OptionLine::Entry {
                    value: entry_value, ..
                } = line
                {
                    old_value = Some(std::mem::replace(entry_value, value.to_string()));
                }
                true
            } else {
                !matches!(line, OptionLine::Entry { key: entry_key, .. } if entry_key == key)
            };
            index += 1;
            keep
        });
        Ok(old_value)
    }

    /// 删除某个键的所有行，保留其余原始行；返回是否真的删除了内容。
    #[allow(dead_code)]
    pub fn remove(&mut self, key: &str) -> bool {
        let before = self.lines.len();
        self.lines.retain(
            |line| !matches!(line, OptionLine::Entry { key: entry_key, .. } if entry_key == key),
        );
        self.lines.len() != before
    }

    /// 读取 `options.txt`；文件不存在时返回空配置（与参考实现 `Load()` 一致）。
    #[allow(dead_code)]
    pub fn load(path: impl AsRef<Path>) -> Result<Self, GameSettingsError> {
        load_options(path)
    }

    /// 以临时文件 + 原子替换写回 `options.txt`，必要时创建父目录。
    #[allow(dead_code)]
    pub fn save(&self, path: impl AsRef<Path>) -> Result<(), GameSettingsError> {
        save_options(path, self)
    }
}

/// 读取并解析 `options.txt`；文件不存在时返回空 [`OptionsFile`]，不创建文件。
pub fn load_options(path: impl AsRef<Path>) -> Result<OptionsFile, GameSettingsError> {
    let path = path.as_ref();
    let bytes = match read_file_limited(path, MAX_OPTIONS_BYTES) {
        Ok(bytes) => bytes,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(OptionsFile::default()),
        Err(error) => return Err(error.into()),
    };
    let text = String::from_utf8(bytes)
        .map_err(|_| GameSettingsError::InvalidOptions("文件不是有效的 UTF-8 文本".to_string()))?;
    Ok(parse_options(&text))
}

/// 原子保存 `options.txt`。
pub fn save_options(
    path: impl AsRef<Path>,
    options: &OptionsFile,
) -> Result<(), GameSettingsError> {
    atomic_write(path.as_ref(), options.to_text().as_bytes())?;
    Ok(())
}

/// 读取单个选项；文件或键不存在时返回 `None`。
pub fn get_option(path: impl AsRef<Path>, key: &str) -> Result<Option<String>, GameSettingsError> {
    Ok(load_options(path)?.get(key).map(str::to_string))
}

/// 原子写入单个选项并返回旧值；文件不存在时以空配置为起点创建。
pub fn set_option(
    path: impl AsRef<Path>,
    key: &str,
    value: &str,
) -> Result<Option<String>, GameSettingsError> {
    let path = path.as_ref();
    let mut options = load_options(path)?;
    let old_value = options.set(key, value)?;
    save_options(path, &options)?;
    Ok(old_value)
}

// ---------------------------------------------------------------------------
// gzip / DEFLATE（RFC 1952 / RFC 1951）
// ---------------------------------------------------------------------------
//
// Cargo.toml 没有可直接引用的压缩库，这里自带最小实现：
// 读取覆盖 stored、固定 Huffman、动态 Huffman 三种块，足以解压真实 gzip 文件；
// 写出使用固定 Huffman + 贪心 LZ77，产物是标准 gzip，Minecraft 可直接读取。

fn gzip_error(message: impl Into<String>) -> GameSettingsError {
    GameSettingsError::InvalidGzip(message.into())
}

fn crc32(bytes: &[u8]) -> u32 {
    let mut crc = 0xFFFF_FFFFu32;
    for &byte in bytes {
        crc ^= u32::from(byte);
        for _ in 0..8 {
            let mask = (crc & 1).wrapping_neg();
            crc = (crc >> 1) ^ (0xEDB8_8320 & mask);
        }
    }
    !crc
}

const LENGTH_BASE: [u16; 29] = [
    3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131,
    163, 195, 227, 258,
];
const LENGTH_EXTRA: [u8; 29] = [
    0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0,
];
const DISTANCE_BASE: [u16; 30] = [
    1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537,
    2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577,
];
const DISTANCE_EXTRA: [u8; 30] = [
    0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13,
    13,
];
const CODE_LENGTH_ORDER: [usize; 19] = [
    16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15,
];

struct BitReader<'a> {
    data: &'a [u8],
    position: usize,
    accumulator: u32,
    bit_count: u32,
}

impl<'a> BitReader<'a> {
    fn new(data: &'a [u8]) -> Self {
        Self {
            data,
            position: 0,
            accumulator: 0,
            bit_count: 0,
        }
    }

    fn read_bits(&mut self, count: u32) -> Result<u32, GameSettingsError> {
        debug_assert!(count <= 16);
        if count == 0 {
            return Ok(0);
        }
        while self.bit_count < count {
            let Some(&byte) = self.data.get(self.position) else {
                return Err(gzip_error("DEFLATE 数据在读取位时提前结束"));
            };
            self.accumulator |= u32::from(byte) << self.bit_count;
            self.position += 1;
            self.bit_count += 8;
        }
        let value = self.accumulator & ((1u32 << count) - 1);
        self.accumulator >>= count;
        self.bit_count -= count;
        Ok(value)
    }

    fn align_to_byte(&mut self) {
        let discard = self.bit_count % 8;
        self.accumulator >>= discard;
        self.bit_count -= discard;
    }

    fn read_aligned_u16(&mut self) -> Result<u16, GameSettingsError> {
        self.align_to_byte();
        let bytes = self.read_aligned_bytes(2)?;
        Ok(u16::from_le_bytes([bytes[0], bytes[1]]))
    }

    fn read_aligned_bytes(&mut self, length: usize) -> Result<&'a [u8], GameSettingsError> {
        let end = self
            .position
            .checked_add(length)
            .filter(|&end| end <= self.data.len())
            .ok_or_else(|| gzip_error("DEFLATE 数据在读取字节时提前结束"))?;
        let bytes = &self.data[self.position..end];
        self.position = end;
        Ok(bytes)
    }
}

struct Huffman {
    counts: [u16; 16],
    symbols: Vec<u16>,
}

impl Huffman {
    fn from_lengths(lengths: &[u8]) -> Result<Self, GameSettingsError> {
        let mut counts = [0u16; 16];
        for &length in lengths {
            if length > 15 {
                return Err(gzip_error(format!("Huffman 码长越界：{length}")));
            }
            counts[usize::from(length)] += 1;
        }
        counts[0] = 0;

        let mut remaining: i32 = 1;
        for &count in counts.iter().skip(1) {
            remaining = (remaining << 1) - i32::from(count);
            if remaining < 0 {
                return Err(gzip_error("Huffman 码表过度订阅"));
            }
        }

        let mut offsets = [0u16; 16];
        let mut total = 0u16;
        for length in 1..=15 {
            offsets[length] = total;
            total += counts[length];
        }
        let mut symbols = vec![0u16; usize::from(total)];
        for (symbol, &length) in lengths.iter().enumerate() {
            if length != 0 {
                let offset = usize::from(offsets[usize::from(length)]);
                symbols[offset] = symbol as u16;
                offsets[usize::from(length)] += 1;
            }
        }
        Ok(Self { counts, symbols })
    }

    fn decode(&self, reader: &mut BitReader<'_>) -> Result<u16, GameSettingsError> {
        let mut code: i32 = 0;
        let mut first: i32 = 0;
        let mut index: i32 = 0;
        for length in 1..=15 {
            code |= reader.read_bits(1)? as i32;
            let count = i32::from(self.counts[length]);
            if code < first + count {
                return Ok(self.symbols[(index + code - first) as usize]);
            }
            index += count;
            first = (first + count) << 1;
            code <<= 1;
        }
        Err(gzip_error("遇到未分配的 Huffman 编码"))
    }
}

fn fixed_trees() -> Result<(Huffman, Huffman), GameSettingsError> {
    let mut literal_lengths = [0u8; 288];
    for (symbol, length) in literal_lengths.iter_mut().enumerate() {
        *length = match symbol {
            0..=143 => 8,
            144..=255 => 9,
            256..=279 => 7,
            _ => 8,
        };
    }
    let distance_lengths = [5u8; 32];
    Ok((
        Huffman::from_lengths(&literal_lengths)?,
        Huffman::from_lengths(&distance_lengths)?,
    ))
}

fn dynamic_trees(reader: &mut BitReader<'_>) -> Result<(Huffman, Huffman), GameSettingsError> {
    let literal_count = reader.read_bits(5)? as usize + 257;
    let distance_count = reader.read_bits(5)? as usize + 1;
    let code_length_count = reader.read_bits(4)? as usize + 4;
    if literal_count > 286 || distance_count > 30 {
        return Err(gzip_error("动态 Huffman 码表长度越界"));
    }

    let mut code_lengths = [0u8; 19];
    for &symbol in CODE_LENGTH_ORDER.iter().take(code_length_count) {
        code_lengths[symbol] = reader.read_bits(3)? as u8;
    }
    let code_tree = Huffman::from_lengths(&code_lengths)?;

    let total = literal_count + distance_count;
    let mut lengths: Vec<u8> = Vec::with_capacity(total);
    while lengths.len() < total {
        let symbol = code_tree.decode(reader)?;
        match symbol {
            0..=15 => lengths.push(symbol as u8),
            16 => {
                let Some(&previous) = lengths.last() else {
                    return Err(gzip_error("码长重复码 16 缺少前驱"));
                };
                let repeat = reader.read_bits(2)? as usize + 3;
                if lengths.len() + repeat > total {
                    return Err(gzip_error("码长重复次数越界"));
                }
                lengths.resize(lengths.len() + repeat, previous);
            }
            17 => {
                let repeat = reader.read_bits(3)? as usize + 3;
                if lengths.len() + repeat > total {
                    return Err(gzip_error("零码长重复次数越界"));
                }
                lengths.resize(lengths.len() + repeat, 0);
            }
            18 => {
                let repeat = reader.read_bits(7)? as usize + 11;
                if lengths.len() + repeat > total {
                    return Err(gzip_error("零码长重复次数越界"));
                }
                lengths.resize(lengths.len() + repeat, 0);
            }
            _ => return Err(gzip_error(format!("无效的码长符号：{symbol}"))),
        }
    }

    if lengths[256] == 0 {
        return Err(gzip_error("动态 Huffman 码表缺少块结束符 256"));
    }
    let literal_tree = Huffman::from_lengths(&lengths[..literal_count])?;
    let distance_tree = Huffman::from_lengths(&lengths[literal_count..])?;
    Ok((literal_tree, distance_tree))
}

fn inflate_huffman(
    reader: &mut BitReader<'_>,
    literal_tree: &Huffman,
    distance_tree: &Huffman,
    output: &mut Vec<u8>,
    max_output: usize,
) -> Result<(), GameSettingsError> {
    loop {
        let symbol = literal_tree.decode(reader)?;
        if symbol < 256 {
            if output.len() >= max_output {
                return Err(gzip_error("解压结果超过大小上限"));
            }
            output.push(symbol as u8);
            continue;
        }
        if symbol == 256 {
            return Ok(());
        }
        if symbol > 285 {
            return Err(gzip_error(format!("无效的长度码：{symbol}")));
        }

        let length_index = usize::from(symbol - 257);
        let length = usize::from(LENGTH_BASE[length_index])
            + reader.read_bits(u32::from(LENGTH_EXTRA[length_index]))? as usize;
        let distance_symbol = distance_tree.decode(reader)? as usize;
        if distance_symbol >= DISTANCE_BASE.len() {
            return Err(gzip_error(format!("无效的距离码：{distance_symbol}")));
        }
        let distance = usize::from(DISTANCE_BASE[distance_symbol])
            + reader.read_bits(u32::from(DISTANCE_EXTRA[distance_symbol]))? as usize;
        if distance == 0 || distance > output.len() {
            return Err(gzip_error(format!(
                "匹配距离 {distance} 超出已解压的 {} 字节",
                output.len()
            )));
        }
        if length > max_output - output.len() {
            return Err(gzip_error("解压结果超过大小上限"));
        }
        for _ in 0..length {
            let byte = output[output.len() - distance];
            output.push(byte);
        }
    }
}

fn inflate(data: &[u8], max_output: usize) -> Result<(Vec<u8>, usize), GameSettingsError> {
    let mut reader = BitReader::new(data);
    let mut output = Vec::new();
    loop {
        let final_block = reader.read_bits(1)?;
        let block_type = reader.read_bits(2)?;
        match block_type {
            0 => {
                reader.align_to_byte();
                let length = reader.read_aligned_u16()?;
                let complement = reader.read_aligned_u16()?;
                if length != !complement {
                    return Err(gzip_error("stored 块的 LEN/NLEN 校验失败"));
                }
                let length = usize::from(length);
                if length > max_output - output.len() {
                    return Err(gzip_error("解压结果超过大小上限"));
                }
                let bytes = reader.read_aligned_bytes(length)?;
                output.extend_from_slice(bytes);
            }
            1 => {
                let (literal_tree, distance_tree) = fixed_trees()?;
                inflate_huffman(
                    &mut reader,
                    &literal_tree,
                    &distance_tree,
                    &mut output,
                    max_output,
                )?;
            }
            2 => {
                let (literal_tree, distance_tree) = dynamic_trees(&mut reader)?;
                inflate_huffman(
                    &mut reader,
                    &literal_tree,
                    &distance_tree,
                    &mut output,
                    max_output,
                )?;
            }
            _ => return Err(gzip_error("遇到保留的 DEFLATE 块类型 3")),
        }
        if final_block == 1 {
            break;
        }
    }
    // 结束块之后不足一字节的填充位已经读入 accumulator，position 指向下一个未读字节。
    Ok((output, reader.position))
}

fn gzip_decompress(data: &[u8], max_output: usize) -> Result<Vec<u8>, GameSettingsError> {
    if data.is_empty() {
        return Err(gzip_error("gzip 数据为空"));
    }
    let mut output = Vec::new();
    let mut position = 0usize;
    let mut members = 0usize;

    while position < data.len() {
        let member_start = position;
        if data.len() - position < 10 {
            return Err(gzip_error("gzip 头长度不足 10 字节"));
        }
        if data[position] != 0x1F || data[position + 1] != 0x8B {
            return Err(gzip_error("gzip 魔数不是 1F 8B"));
        }
        if data[position + 2] != 8 {
            return Err(gzip_error(format!(
                "不支持的 gzip 压缩方法：{}",
                data[position + 2]
            )));
        }
        let flags = data[position + 3];
        if flags & 0xE0 != 0 {
            return Err(gzip_error("gzip 头使用了保留标志位"));
        }
        position += 10;

        if flags & 0x04 != 0 {
            if data.len() - position < 2 {
                return Err(gzip_error("gzip FEXTRA 长度被截断"));
            }
            let extra_length =
                usize::from(u16::from_le_bytes([data[position], data[position + 1]]));
            position += 2;
            if data.len() - position < extra_length {
                return Err(gzip_error("gzip FEXTRA 内容被截断"));
            }
            position += extra_length;
        }
        if flags & 0x08 != 0 {
            let end = data[position..]
                .iter()
                .position(|&byte| byte == 0)
                .ok_or_else(|| gzip_error("gzip FNAME 缺少 NUL 结尾"))?;
            position += end + 1;
        }
        if flags & 0x10 != 0 {
            let end = data[position..]
                .iter()
                .position(|&byte| byte == 0)
                .ok_or_else(|| gzip_error("gzip FCOMMENT 缺少 NUL 结尾"))?;
            position += end + 1;
        }
        if flags & 0x02 != 0 {
            if data.len() - position < 2 {
                return Err(gzip_error("gzip FHCRC 被截断"));
            }
            let expected = u16::from_le_bytes([data[position], data[position + 1]]);
            let actual = (crc32(&data[member_start..position]) & 0xFFFF) as u16;
            if actual != expected {
                return Err(gzip_error("gzip 头 CRC16 校验失败"));
            }
            position += 2;
        }

        let remaining_capacity = max_output.saturating_sub(output.len());
        let (chunk, consumed) = inflate(&data[position..], remaining_capacity)?;
        position += consumed;
        if data.len() - position < 8 {
            return Err(gzip_error("gzip 尾部 8 字节被截断"));
        }
        let expected_crc = u32::from_le_bytes([
            data[position],
            data[position + 1],
            data[position + 2],
            data[position + 3],
        ]);
        let expected_size = u32::from_le_bytes([
            data[position + 4],
            data[position + 5],
            data[position + 6],
            data[position + 7],
        ]);
        position += 8;
        if crc32(&chunk) != expected_crc {
            return Err(gzip_error("gzip CRC32 校验失败"));
        }
        if chunk.len() as u32 != expected_size {
            return Err(gzip_error("gzip ISIZE 校验失败"));
        }
        if output.len() + chunk.len() > max_output {
            return Err(gzip_error("解压结果超过大小上限"));
        }
        output.extend_from_slice(&chunk);
        members += 1;
    }

    if members == 0 {
        return Err(gzip_error("gzip 数据不包含任何成员"));
    }
    Ok(output)
}

struct BitWriter {
    output: Vec<u8>,
    accumulator: u64,
    bit_count: u32,
}

impl BitWriter {
    fn new() -> Self {
        Self {
            output: Vec::new(),
            accumulator: 0,
            bit_count: 0,
        }
    }

    fn write_bits(&mut self, value: u32, count: u32) {
        if count == 0 {
            return;
        }
        let mask = (1u64 << count) - 1;
        self.accumulator |= (u64::from(value) & mask) << self.bit_count;
        self.bit_count += count;
        while self.bit_count >= 8 {
            self.output.push((self.accumulator & 0xFF) as u8);
            self.accumulator >>= 8;
            self.bit_count -= 8;
        }
    }

    fn write_huffman_code(&mut self, code: u32, bit_length: u32) {
        // 码表里的规范码按 MSB 优先书写，DEFLATE 位流按 LSB 优先装填。
        let reversed = code.reverse_bits() >> (32 - bit_length);
        self.write_bits(reversed, bit_length);
    }

    fn finish(mut self) -> Vec<u8> {
        if self.bit_count > 0 {
            self.output.push((self.accumulator & 0xFF) as u8);
        }
        self.output
    }
}

fn write_fixed_symbol(writer: &mut BitWriter, symbol: u16) {
    match symbol {
        0..=143 => writer.write_huffman_code(u32::from(symbol) + 0x30, 8),
        144..=255 => writer.write_huffman_code(u32::from(symbol - 144) + 0x190, 9),
        256..=279 => writer.write_huffman_code(u32::from(symbol - 256), 7),
        280..=287 => writer.write_huffman_code(u32::from(symbol - 280) + 0xC0, 8),
        _ => {}
    }
}

fn encode_length(length: usize) -> (u16, u32, u32) {
    if length == 258 {
        return (285, 0, 0);
    }
    for (index, &base) in LENGTH_BASE.iter().enumerate().take(28) {
        let base = usize::from(base);
        let extra_bits = u32::from(LENGTH_EXTRA[index]);
        let maximum = base + ((1usize << extra_bits) - 1);
        if (base..=maximum).contains(&length) {
            return (257 + index as u16, (length - base) as u32, extra_bits);
        }
    }
    unreachable!("LZ77 匹配长度必须落在 3..=258")
}

fn encode_distance(distance: usize) -> (u8, u32, u32) {
    for (index, &base) in DISTANCE_BASE.iter().enumerate() {
        let base = usize::from(base);
        let extra_bits = u32::from(DISTANCE_EXTRA[index]);
        let maximum = base + ((1usize << extra_bits) - 1);
        if (base..=maximum).contains(&distance) {
            return (index as u8, (distance - base) as u32, extra_bits);
        }
    }
    unreachable!("LZ77 匹配距离必须落在 1..=32768")
}

const MIN_MATCH: usize = 3;
const MAX_MATCH: usize = 258;
const MAX_WINDOW: usize = 32_768;
const MAX_CHAIN: usize = 24;
const HASH_BITS: u32 = 15;
const HASH_SIZE: usize = 1 << HASH_BITS;

fn hash3(data: &[u8], position: usize) -> usize {
    let value = (u32::from(data[position]) << 16)
        | (u32::from(data[position + 1]) << 8)
        | u32::from(data[position + 2]);
    (value.wrapping_mul(0x1E35_A7BD) >> (32 - HASH_BITS)) as usize
}

fn insert_hash(data: &[u8], position: usize, head: &mut [u32], previous: &mut [u32]) {
    if position + MIN_MATCH > data.len() {
        return;
    }
    let hash = hash3(data, position);
    previous[position] = head[hash];
    head[hash] = position as u32;
}

fn emit_match(writer: &mut BitWriter, length: usize, distance: usize) {
    let (symbol, length_extra, length_bits) = encode_length(length);
    write_fixed_symbol(writer, symbol);
    writer.write_bits(length_extra, length_bits);
    let (distance_code, distance_extra, distance_bits) = encode_distance(distance);
    writer.write_huffman_code(u32::from(distance_code), 5);
    writer.write_bits(distance_extra, distance_bits);
}

fn deflate_fixed(data: &[u8]) -> Vec<u8> {
    let mut writer = BitWriter::new();
    writer.write_bits(1, 1);
    writer.write_bits(1, 2);

    let mut head = vec![u32::MAX; HASH_SIZE];
    let mut previous = vec![u32::MAX; data.len()];
    let mut position = 0usize;
    while position < data.len() {
        let mut best_length = 0usize;
        let mut best_distance = 0usize;
        if position + MIN_MATCH <= data.len() {
            let mut candidate = head[hash3(data, position)];
            let mut chain = 0usize;
            let maximum_length = (data.len() - position).min(MAX_MATCH);
            while candidate != u32::MAX && chain < MAX_CHAIN {
                let candidate_position = candidate as usize;
                let distance = position - candidate_position;
                if distance > MAX_WINDOW {
                    break;
                }
                let mut length = 0usize;
                while length < maximum_length
                    && data[candidate_position + length] == data[position + length]
                {
                    length += 1;
                }
                if length >= MIN_MATCH && length > best_length {
                    best_length = length;
                    best_distance = distance;
                    if length == maximum_length {
                        break;
                    }
                }
                candidate = previous[candidate_position];
                chain += 1;
            }
        }

        if best_length >= MIN_MATCH {
            emit_match(&mut writer, best_length, best_distance);
            for inserted in position..position + best_length {
                insert_hash(data, inserted, &mut head, &mut previous);
            }
            position += best_length;
        } else {
            write_fixed_symbol(&mut writer, u16::from(data[position]));
            insert_hash(data, position, &mut head, &mut previous);
            position += 1;
        }
    }
    write_fixed_symbol(&mut writer, 256);
    writer.finish()
}

fn gzip_compress(data: &[u8]) -> Vec<u8> {
    let mut output = Vec::with_capacity(data.len() + 32);
    // ID1 ID2 CM=deflate FLG=0 MTIME=0 XFL=0 OS=unknown
    output.extend_from_slice(&[0x1F, 0x8B, 0x08, 0x00, 0, 0, 0, 0, 0, 0xFF]);
    output.extend_from_slice(&deflate_fixed(data));
    output.extend_from_slice(&crc32(data).to_le_bytes());
    output.extend_from_slice(&(data.len() as u32).to_le_bytes());
    output
}

// ---------------------------------------------------------------------------
// NBT（Named Binary Tag）
// ---------------------------------------------------------------------------

const TAG_END: u8 = 0;
const TAG_BYTE: u8 = 1;
const TAG_SHORT: u8 = 2;
const TAG_INT: u8 = 3;
const TAG_LONG: u8 = 4;
const TAG_FLOAT: u8 = 5;
const TAG_DOUBLE: u8 = 6;
const TAG_BYTE_ARRAY: u8 = 7;
const TAG_STRING: u8 = 8;
const TAG_LIST: u8 = 9;
const TAG_COMPOUND: u8 = 10;
const TAG_INT_ARRAY: u8 = 11;
const TAG_LONG_ARRAY: u8 = 12;

const MAX_NBT_DEPTH: usize = 128;
const MAX_NBT_LIST_LEN: usize = 1_000_000;

fn nbt_error(message: impl Into<String>) -> GameSettingsError {
    GameSettingsError::InvalidNbt(message.into())
}

fn servers_error(message: impl Into<String>) -> GameSettingsError {
    GameSettingsError::InvalidServers(message.into())
}

/// 完整 NBT 标签集合，用于无损保留 `servers.dat` 中未建模的字段。
///
/// 列表的元素类型不单独存储，由元素推断：空列表写作 `TAG_End`，非空列表要求
/// 所有元素标签类型一致。`End` 只作为 compound 终止符出现，不是值。
#[derive(Debug, Clone, PartialEq)]
pub enum NbtTag {
    Byte(i8),
    Short(i16),
    Int(i32),
    Long(i64),
    Float(f32),
    Double(f64),
    ByteArray(Vec<u8>),
    String(String),
    List(Vec<NbtTag>),
    Compound(NbtCompound),
    IntArray(Vec<i32>),
    LongArray(Vec<i64>),
}

impl NbtTag {
    fn tag_id(&self) -> u8 {
        match self {
            Self::Byte(_) => TAG_BYTE,
            Self::Short(_) => TAG_SHORT,
            Self::Int(_) => TAG_INT,
            Self::Long(_) => TAG_LONG,
            Self::Float(_) => TAG_FLOAT,
            Self::Double(_) => TAG_DOUBLE,
            Self::ByteArray(_) => TAG_BYTE_ARRAY,
            Self::String(_) => TAG_STRING,
            Self::List(_) => TAG_LIST,
            Self::Compound(_) => TAG_COMPOUND,
            Self::IntArray(_) => TAG_INT_ARRAY,
            Self::LongArray(_) => TAG_LONG_ARRAY,
        }
    }
}

/// 保持字段插入顺序的 NBT compound；同名字段以后写入的值为准。
#[derive(Debug, Clone, Default, PartialEq)]
pub struct NbtCompound {
    entries: Vec<(String, NbtTag)>,
}

impl NbtCompound {
    #[allow(dead_code)]
    pub fn new() -> Self {
        Self::default()
    }

    pub fn get(&self, name: &str) -> Option<&NbtTag> {
        self.entries
            .iter()
            .rev()
            .find(|(key, _)| key == name)
            .map(|(_, tag)| tag)
    }

    #[allow(dead_code)]
    pub fn get_mut(&mut self, name: &str) -> Option<&mut NbtTag> {
        self.entries
            .iter_mut()
            .rev()
            .find(|(key, _)| key == name)
            .map(|(_, tag)| tag)
    }

    #[allow(dead_code)]
    pub fn contains(&self, name: &str) -> bool {
        self.entries.iter().any(|(key, _)| key == name)
    }

    /// 已有同名字段时原位替换并返回旧值（保留字段位置），否则追加到末尾。
    pub fn insert(&mut self, name: impl Into<String>, tag: NbtTag) -> Option<NbtTag> {
        let name = name.into();
        if let Some((_, existing)) = self.entries.iter_mut().rev().find(|(key, _)| key == &name) {
            Some(std::mem::replace(existing, tag))
        } else {
            self.entries.push((name, tag));
            None
        }
    }

    pub fn remove(&mut self, name: &str) -> Option<NbtTag> {
        let index = self.entries.iter().rposition(|(key, _)| key == name)?;
        Some(self.entries.remove(index).1)
    }

    #[allow(dead_code)]
    pub fn len(&self) -> usize {
        self.entries.len()
    }

    #[allow(dead_code)]
    pub fn is_empty(&self) -> bool {
        self.entries.is_empty()
    }

    pub fn iter(&self) -> impl Iterator<Item = (&str, &NbtTag)> {
        self.entries.iter().map(|(name, tag)| (name.as_str(), tag))
    }
}

fn push_modified_utf8_unit(unit: u16, output: &mut Vec<u8>) {
    output.push(0xE0 | (unit >> 12) as u8);
    output.push(0x80 | (((unit >> 6) & 0x3F) as u8));
    output.push(0x80 | ((unit & 0x3F) as u8));
}

// Minecraft 的 NBT 字符串走 Java DataOutput.writeUTF（Modified UTF-8），
// 非 BMP 字符会被写成两个三字节代理项；普通 UTF-8 解码器会拒绝这种字节序列。
fn encode_modified_utf8(text: &str) -> Result<Vec<u8>, GameSettingsError> {
    let mut bytes = Vec::with_capacity(text.len());
    for character in text.chars() {
        let code = character as u32;
        if code == 0 {
            bytes.extend_from_slice(&[0xC0, 0x80]);
        } else if code <= 0x7F {
            bytes.push(code as u8);
        } else if code <= 0x7FF {
            bytes.push(0xC0 | (code >> 6) as u8);
            bytes.push(0x80 | (code & 0x3F) as u8);
        } else if code <= 0xFFFF {
            push_modified_utf8_unit(code as u16, &mut bytes);
        } else {
            let mut units = [0u16; 2];
            for unit in character.encode_utf16(&mut units) {
                push_modified_utf8_unit(*unit, &mut bytes);
            }
        }
        if bytes.len() > usize::from(u16::MAX) {
            return Err(nbt_error("字符串编码后超过 NBT 的 65535 字节上限"));
        }
    }
    Ok(bytes)
}

fn decode_modified_utf8(bytes: &[u8]) -> Result<String, GameSettingsError> {
    let mut units: Vec<u16> = Vec::with_capacity(bytes.len());
    let mut index = 0usize;
    while index < bytes.len() {
        let first = bytes[index];
        match first {
            0x00..=0x7F => {
                units.push(u16::from(first));
                index += 1;
            }
            0xC0 => {
                if bytes.get(index + 1) != Some(&0x80) {
                    return Err(nbt_error("NBT 字符串包含无效的 Modified UTF-8 序列"));
                }
                units.push(0);
                index += 2;
            }
            0xC2..=0xDF => {
                let second = *bytes
                    .get(index + 1)
                    .ok_or_else(|| nbt_error("NBT 字符串的 Modified UTF-8 序列被截断"))?;
                if second & 0xC0 != 0x80 {
                    return Err(nbt_error("NBT 字符串包含无效的 Modified UTF-8 续字节"));
                }
                units.push(((u16::from(first & 0x1F)) << 6) | u16::from(second & 0x3F));
                index += 2;
            }
            0xE0..=0xEF => {
                let second = *bytes
                    .get(index + 1)
                    .ok_or_else(|| nbt_error("NBT 字符串的 Modified UTF-8 序列被截断"))?;
                let third = *bytes
                    .get(index + 2)
                    .ok_or_else(|| nbt_error("NBT 字符串的 Modified UTF-8 序列被截断"))?;
                if second & 0xC0 != 0x80 || third & 0xC0 != 0x80 {
                    return Err(nbt_error("NBT 字符串包含无效的 Modified UTF-8 续字节"));
                }
                let unit = (u16::from(first & 0x0F) << 12)
                    | (u16::from(second & 0x3F) << 6)
                    | u16::from(third & 0x3F);
                units.push(unit);
                index += 3;
            }
            0xF0..=0xF4 => {
                // 非 Java 写入器可能直接写标准 UTF-8 四字节序列；按标准解码成 UTF-16 代理对。
                let rest = bytes
                    .get(index + 1..index + 4)
                    .ok_or_else(|| nbt_error("NBT 字符串的 UTF-8 序列被截断"))?;
                if rest.iter().any(|byte| byte & 0xC0 != 0x80) {
                    return Err(nbt_error("NBT 字符串包含无效的 UTF-8 续字节"));
                }
                let code = (u32::from(first & 0x07) << 18)
                    | (u32::from(rest[0] & 0x3F) << 12)
                    | (u32::from(rest[1] & 0x3F) << 6)
                    | u32::from(rest[2] & 0x3F);
                let Some(character) = char::from_u32(code) else {
                    return Err(nbt_error("NBT 字符串包含超出 Unicode 范围的码点"));
                };
                units.extend_from_slice(character.encode_utf16(&mut [0u16; 2]));
                index += 4;
            }
            _ => return Err(nbt_error("NBT 字符串包含无效的 Modified UTF-8 首字节")),
        }
    }
    String::from_utf16(&units).map_err(|_| nbt_error("NBT 字符串包含未配对的 UTF-16 代理项"))
}

fn decode_nbt_string(bytes: &[u8]) -> Result<String, GameSettingsError> {
    match std::str::from_utf8(bytes) {
        Ok(text) => Ok(text.to_string()),
        Err(_) => decode_modified_utf8(bytes),
    }
}

fn write_nbt_string(text: &str, output: &mut Vec<u8>) -> Result<(), GameSettingsError> {
    let bytes = encode_modified_utf8(text)?;
    let length = u16::try_from(bytes.len())
        .map_err(|_| nbt_error("字符串编码后超过 NBT 的 65535 字节上限"))?;
    output.extend_from_slice(&length.to_be_bytes());
    output.extend_from_slice(&bytes);
    Ok(())
}

fn write_int_length(
    length: usize,
    label: &str,
    output: &mut Vec<u8>,
) -> Result<(), GameSettingsError> {
    let length =
        i32::try_from(length).map_err(|_| nbt_error(format!("{label} 长度超过 i32 上限")))?;
    output.extend_from_slice(&length.to_be_bytes());
    Ok(())
}

fn write_compound_payload(
    compound: &NbtCompound,
    output: &mut Vec<u8>,
) -> Result<(), GameSettingsError> {
    for (name, tag) in compound.iter() {
        output.push(tag.tag_id());
        write_nbt_string(name, output)?;
        write_tag_payload(tag, output)?;
    }
    output.push(TAG_END);
    Ok(())
}

fn write_tag_payload(tag: &NbtTag, output: &mut Vec<u8>) -> Result<(), GameSettingsError> {
    match tag {
        NbtTag::Byte(value) => output.push(*value as u8),
        NbtTag::Short(value) => output.extend_from_slice(&value.to_be_bytes()),
        NbtTag::Int(value) => output.extend_from_slice(&value.to_be_bytes()),
        NbtTag::Long(value) => output.extend_from_slice(&value.to_be_bytes()),
        NbtTag::Float(value) => output.extend_from_slice(&value.to_be_bytes()),
        NbtTag::Double(value) => output.extend_from_slice(&value.to_be_bytes()),
        NbtTag::ByteArray(bytes) => {
            write_int_length(bytes.len(), "TAG_ByteArray", output)?;
            output.extend_from_slice(bytes);
        }
        NbtTag::String(text) => write_nbt_string(text, output)?,
        NbtTag::List(items) => {
            let element_id = items.first().map_or(TAG_END, NbtTag::tag_id);
            output.push(element_id);
            write_int_length(items.len(), "TAG_List", output)?;
            for item in items {
                if item.tag_id() != element_id {
                    return Err(nbt_error("TAG_List 的元素类型不一致"));
                }
                write_tag_payload(item, output)?;
            }
        }
        NbtTag::Compound(compound) => write_compound_payload(compound, output)?,
        NbtTag::IntArray(values) => {
            write_int_length(values.len(), "TAG_IntArray", output)?;
            for value in values {
                output.extend_from_slice(&value.to_be_bytes());
            }
        }
        NbtTag::LongArray(values) => {
            write_int_length(values.len(), "TAG_LongArray", output)?;
            for value in values {
                output.extend_from_slice(&value.to_be_bytes());
            }
        }
    }
    Ok(())
}

/// 编码一个名为 `root_name` 的根 TAG_Compound（`servers.dat` 的根名通常为空字符串）。
pub fn encode_nbt_root(root_name: &str, root: &NbtCompound) -> Result<Vec<u8>, GameSettingsError> {
    let mut output = Vec::new();
    output.push(TAG_COMPOUND);
    write_nbt_string(root_name, &mut output)?;
    write_compound_payload(root, &mut output)?;
    Ok(output)
}

struct NbtReader<'a> {
    data: &'a [u8],
    position: usize,
}

impl<'a> NbtReader<'a> {
    fn new(data: &'a [u8]) -> Self {
        Self { data, position: 0 }
    }

    fn remaining(&self) -> usize {
        self.data.len() - self.position
    }

    fn read_exact(&mut self, length: usize) -> Result<&'a [u8], GameSettingsError> {
        let end = self
            .position
            .checked_add(length)
            .filter(|&end| end <= self.data.len())
            .ok_or_else(|| nbt_error("NBT 数据提前结束"))?;
        let bytes = &self.data[self.position..end];
        self.position = end;
        Ok(bytes)
    }

    fn read_fixed<const N: usize>(&mut self) -> Result<[u8; N], GameSettingsError> {
        let bytes = self.read_exact(N)?;
        let mut array = [0u8; N];
        array.copy_from_slice(bytes);
        Ok(array)
    }

    fn read_u8(&mut self) -> Result<u8, GameSettingsError> {
        Ok(self.read_exact(1)?[0])
    }

    fn read_u16(&mut self) -> Result<u16, GameSettingsError> {
        Ok(u16::from_be_bytes(self.read_fixed()?))
    }

    fn read_i32(&mut self) -> Result<i32, GameSettingsError> {
        Ok(i32::from_be_bytes(self.read_fixed()?))
    }

    fn read_i64(&mut self) -> Result<i64, GameSettingsError> {
        Ok(i64::from_be_bytes(self.read_fixed()?))
    }

    fn read_length(&mut self, label: &str) -> Result<usize, GameSettingsError> {
        let length = self.read_i32()?;
        if length < 0 {
            return Err(nbt_error(format!("{label} 的长度为负数：{length}")));
        }
        Ok(length as usize)
    }

    fn read_string(&mut self) -> Result<String, GameSettingsError> {
        let length = usize::from(self.read_u16()?);
        let bytes = self.read_exact(length)?;
        decode_nbt_string(bytes)
    }

    fn read_root(&mut self) -> Result<(String, NbtCompound), GameSettingsError> {
        let tag_id = self.read_u8()?;
        if tag_id != TAG_COMPOUND {
            return Err(nbt_error(format!(
                "根标签必须是 TAG_Compound，实际类型为 {tag_id}"
            )));
        }
        let name = self.read_string()?;
        let mut root = NbtCompound::new();
        self.read_compound_body(&mut root, 0)?;
        Ok((name, root))
    }

    fn read_compound_body(
        &mut self,
        target: &mut NbtCompound,
        depth: usize,
    ) -> Result<(), GameSettingsError> {
        if depth > MAX_NBT_DEPTH {
            return Err(nbt_error("NBT 嵌套层级超过上限"));
        }
        loop {
            let tag_id = self.read_u8()?;
            if tag_id == TAG_END {
                return Ok(());
            }
            if tag_id > TAG_LONG_ARRAY {
                return Err(nbt_error(format!("未知的 NBT 标签类型：{tag_id}")));
            }
            let name = self.read_string()?;
            let tag = self.read_payload(tag_id, depth + 1)?;
            target.insert(name, tag);
        }
    }

    fn read_payload(&mut self, tag_id: u8, depth: usize) -> Result<NbtTag, GameSettingsError> {
        if depth > MAX_NBT_DEPTH {
            return Err(nbt_error("NBT 嵌套层级超过上限"));
        }
        match tag_id {
            TAG_BYTE => Ok(NbtTag::Byte(self.read_u8()? as i8)),
            TAG_SHORT => Ok(NbtTag::Short(i16::from_be_bytes(self.read_fixed()?))),
            TAG_INT => Ok(NbtTag::Int(self.read_i32()?)),
            TAG_LONG => Ok(NbtTag::Long(self.read_i64()?)),
            TAG_FLOAT => Ok(NbtTag::Float(f32::from_be_bytes(self.read_fixed()?))),
            TAG_DOUBLE => Ok(NbtTag::Double(f64::from_be_bytes(self.read_fixed()?))),
            TAG_BYTE_ARRAY => {
                let length = self.read_length("TAG_ByteArray")?;
                if length > self.remaining() {
                    return Err(nbt_error("TAG_ByteArray 长度超出剩余数据"));
                }
                Ok(NbtTag::ByteArray(self.read_exact(length)?.to_vec()))
            }
            TAG_STRING => Ok(NbtTag::String(self.read_string()?)),
            TAG_LIST => {
                let element_id = self.read_u8()?;
                let length = self.read_length("TAG_List")?;
                if element_id == TAG_END {
                    if length != 0 {
                        return Err(nbt_error("TAG_List 元素类型为 TAG_End 但长度非零"));
                    }
                    return Ok(NbtTag::List(Vec::new()));
                }
                if element_id > TAG_LONG_ARRAY {
                    return Err(nbt_error(format!("TAG_List 元素类型无效：{element_id}")));
                }
                if length > MAX_NBT_LIST_LEN {
                    return Err(nbt_error(format!(
                        "TAG_List 长度 {length} 超过上限 {MAX_NBT_LIST_LEN}"
                    )));
                }
                // 任何标签负载至少占 1 字节，长度不可能超过剩余输入。
                if length > self.remaining() {
                    return Err(nbt_error("TAG_List 长度超出剩余数据"));
                }
                let mut items = Vec::with_capacity(length);
                for _ in 0..length {
                    items.push(self.read_payload(element_id, depth + 1)?);
                }
                Ok(NbtTag::List(items))
            }
            TAG_COMPOUND => {
                let mut compound = NbtCompound::new();
                self.read_compound_body(&mut compound, depth)?;
                Ok(NbtTag::Compound(compound))
            }
            TAG_INT_ARRAY => {
                let length = self.read_length("TAG_IntArray")?;
                if length > self.remaining() / 4 {
                    return Err(nbt_error("TAG_IntArray 长度超出剩余数据"));
                }
                let mut values = Vec::with_capacity(length);
                for _ in 0..length {
                    values.push(i32::from_be_bytes(self.read_fixed()?));
                }
                Ok(NbtTag::IntArray(values))
            }
            TAG_LONG_ARRAY => {
                let length = self.read_length("TAG_LongArray")?;
                if length > self.remaining() / 8 {
                    return Err(nbt_error("TAG_LongArray 长度超出剩余数据"));
                }
                let mut values = Vec::with_capacity(length);
                for _ in 0..length {
                    values.push(i64::from_be_bytes(self.read_fixed()?));
                }
                Ok(NbtTag::LongArray(values))
            }
            _ => Err(nbt_error(format!("无法读取 NBT 标签类型：{tag_id}"))),
        }
    }
}

/// 解码单个根 TAG_Compound；根标签之后不允许多余字节。
pub fn decode_nbt_root(data: &[u8]) -> Result<(String, NbtCompound), GameSettingsError> {
    let mut reader = NbtReader::new(data);
    let (name, root) = reader.read_root()?;
    if reader.remaining() != 0 {
        return Err(nbt_error(format!(
            "根 compound 之后还有 {} 个多余字节",
            reader.remaining()
        )));
    }
    Ok((name, root))
}

// ---------------------------------------------------------------------------
// servers.dat
// ---------------------------------------------------------------------------

/// `servers.dat` 中一条服务器的可编辑字段。
///
/// JSON 字段为 camelCase：`name`、`address`、`icon`、`acceptTextures`、`hidden`。
/// 更新已有条目时，条目的未知 NBT 字段保持原样。
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ServerEntry {
    pub name: String,
    /// 对应 NBT 的 `ip`，形如 `host` 或 `host:port`。
    pub address: String,
    /// 对应 NBT 的 `icon`（base64 PNG）；缺失或空字符串都读取为 `None`。
    pub icon: Option<String>,
    /// 对应 NBT 的 `acceptTextures` byte；缺失时按 `false` 读取。
    pub accept_textures: bool,
    /// `Some` 时写出 `hidden` byte；读取时缺失或非数值标签为 `None`。
    /// 更新已有条目时传 `None` 不会清除原有的 `hidden` 标签。
    pub hidden: Option<bool>,
}

/// `servers.dat` 的完整内存表示。
///
/// 根 compound 中除 `servers` 外的字段、根名、每条服务器的未知字段都会保留；
/// 保存时只重建 `servers` 列表并保持它在根 compound 中的原位置。添加/更新按 `address`
/// 忽略 ASCII 大小写匹配；删除会移除所有地址匹配的条目。
#[derive(Debug, Clone, PartialEq, Default)]
pub struct ServersFile {
    root_name: String,
    root_fields: Vec<(String, NbtTag)>,
    servers_index: usize,
    servers: Vec<ServerEntry>,
    raw_servers: Vec<NbtCompound>,
}

fn bool_from_nbt(tag: &NbtTag) -> Option<bool> {
    match tag {
        NbtTag::Byte(value) => Some(*value != 0),
        NbtTag::Short(value) => Some(*value != 0),
        NbtTag::Int(value) => Some(*value != 0),
        NbtTag::Long(value) => Some(*value != 0),
        NbtTag::Float(value) => Some(*value != 0.0),
        NbtTag::Double(value) => Some(*value != 0.0),
        _ => None,
    }
}

fn optional_string_field(compound: &NbtCompound, field: &str) -> Result<Option<String>, String> {
    match compound.get(field) {
        None => Ok(None),
        Some(NbtTag::String(text)) => Ok(Some(text.clone())),
        Some(_) => Err(format!("字段 {field} 不是 TAG_String")),
    }
}

fn optional_bool_field(compound: &NbtCompound, field: &str) -> Result<Option<bool>, String> {
    match compound.get(field) {
        None => Ok(None),
        Some(tag) => bool_from_nbt(tag)
            .map(Some)
            .ok_or_else(|| format!("字段 {field} 不是数值/布尔标签")),
    }
}

fn server_from_nbt(compound: &NbtCompound) -> Result<ServerEntry, String> {
    let name = optional_string_field(compound, "name")?.unwrap_or_default();
    let address = optional_string_field(compound, "ip")?.unwrap_or_default();
    let icon = optional_string_field(compound, "icon")?.filter(|value| !value.is_empty());
    let accept_textures = optional_bool_field(compound, "acceptTextures")?.unwrap_or(false);
    // hidden 不是原版必填字段：遇到非数值内容时按未知字段处理，保留原始标签。
    let hidden = compound.get("hidden").and_then(bool_from_nbt);
    Ok(ServerEntry {
        name,
        address,
        icon,
        accept_textures,
        hidden,
    })
}

fn nbt_bool(value: bool) -> NbtTag {
    NbtTag::Byte(if value { 1 } else { 0 })
}

fn apply_server_to_nbt(compound: &mut NbtCompound, entry: &ServerEntry) {
    compound.insert("name", NbtTag::String(entry.name.clone()));
    compound.insert("ip", NbtTag::String(entry.address.clone()));
    match &entry.icon {
        Some(icon) if !icon.is_empty() => {
            compound.insert("icon", NbtTag::String(icon.clone()));
        }
        _ => {
            compound.remove("icon");
        }
    }
    compound.insert("acceptTextures", nbt_bool(entry.accept_textures));
    if let Some(hidden) = entry.hidden {
        compound.insert("hidden", nbt_bool(hidden));
    }
}

fn server_to_nbt(entry: &ServerEntry) -> NbtCompound {
    let mut compound = NbtCompound::new();
    apply_server_to_nbt(&mut compound, entry);
    compound
}

impl ServersFile {
    #[allow(dead_code)]
    pub fn new() -> Self {
        Self::default()
    }

    pub fn servers(&self) -> &[ServerEntry] {
        &self.servers
    }

    #[allow(dead_code)]
    pub fn len(&self) -> usize {
        self.servers.len()
    }

    #[allow(dead_code)]
    pub fn is_empty(&self) -> bool {
        self.servers.is_empty()
    }

    /// 按地址（忽略 ASCII 大小写）查找第一条匹配的服务器。
    #[allow(dead_code)]
    pub fn get(&self, address: &str) -> Option<&ServerEntry> {
        self.servers
            .iter()
            .find(|server| server.address.eq_ignore_ascii_case(address))
    }

    /// 地址已存在则原位更新（保留未知字段），否则追加到末尾。
    /// 返回 `true` 表示更新了已有条目，`false` 表示新增。
    pub fn add_or_update(&mut self, mut server: ServerEntry) -> bool {
        if server.icon.as_deref() == Some("") {
            server.icon = None;
        }
        let Some(index) = self
            .servers
            .iter()
            .position(|existing| existing.address.eq_ignore_ascii_case(&server.address))
        else {
            self.raw_servers.push(server_to_nbt(&server));
            self.servers.push(server);
            return false;
        };

        let mut updated = server;
        if updated.hidden.is_none() {
            updated.hidden = self.servers[index].hidden;
        }
        debug_assert_eq!(self.raw_servers.len(), self.servers.len());
        if let Some(raw) = self.raw_servers.get_mut(index) {
            apply_server_to_nbt(raw, &updated);
        }
        self.servers[index] = updated;
        true
    }

    /// 删除所有地址匹配（忽略 ASCII 大小写）的条目；返回是否删除了内容。
    pub fn remove(&mut self, address: &str) -> bool {
        let remove_flags: Vec<bool> = self
            .servers
            .iter()
            .map(|server| server.address.eq_ignore_ascii_case(address))
            .collect();
        if !remove_flags.iter().any(|&remove| remove) {
            return false;
        }
        let mut typed_flags = remove_flags.iter().copied();
        self.servers
            .retain(|_| !typed_flags.next().unwrap_or(false));
        let mut raw_flags = remove_flags.into_iter();
        self.raw_servers
            .retain(|_| !raw_flags.next().unwrap_or(false));
        true
    }

    /// 清空服务器列表，保留根 compound 的其余字段与根名。
    #[allow(dead_code)]
    pub fn clear(&mut self) {
        self.servers.clear();
        self.raw_servers.clear();
    }

    fn from_root(root_name: String, root: NbtCompound) -> Result<Self, GameSettingsError> {
        let mut raw_list = Vec::new();
        let mut root_fields = Vec::new();
        let mut servers_index = None;
        for (name, tag) in root.entries {
            if name == "servers" {
                match tag {
                    NbtTag::List(items) => {
                        servers_index = Some(root_fields.len());
                        raw_list = items;
                    }
                    _ => {
                        return Err(servers_error("根 compound 的 servers 字段不是 TAG_List"));
                    }
                }
            } else {
                root_fields.push((name, tag));
            }
        }
        let mut servers = Vec::with_capacity(raw_list.len());
        let mut raw_servers = Vec::with_capacity(raw_list.len());
        for (index, item) in raw_list.into_iter().enumerate() {
            let NbtTag::Compound(compound) = item else {
                return Err(servers_error(format!("servers[{index}] 不是 TAG_Compound")));
            };
            let entry = server_from_nbt(&compound)
                .map_err(|message| servers_error(format!("servers[{index}]：{message}")))?;
            servers.push(entry);
            raw_servers.push(compound);
        }
        Ok(Self {
            root_name,
            servers_index: servers_index.unwrap_or(root_fields.len()),
            root_fields,
            servers,
            raw_servers,
        })
    }

    /// 解析 `servers.dat` 的原始字节：gzip 压缩的 NBT，或兼容未压缩的裸 NBT。
    /// 保留根与每条服务器的未知字段。
    pub fn from_bytes(bytes: &[u8]) -> Result<Self, GameSettingsError> {
        let nbt_bytes;
        let nbt: &[u8] = if bytes.starts_with(&[0x1F, 0x8B]) {
            nbt_bytes = gzip_decompress(bytes, MAX_SERVERS_BYTES)?;
            &nbt_bytes
        } else {
            if bytes.len() > MAX_SERVERS_BYTES {
                return Err(servers_error(format!(
                    "未压缩 NBT 超过 {MAX_SERVERS_BYTES} 字节上限"
                )));
            }
            bytes
        };
        let (root_name, root) = decode_nbt_root(nbt)?;
        Self::from_root(root_name, root)
    }

    /// 编码为标准 gzip 压缩的 `servers.dat`；每次保存都重新压缩并重建 `servers` 列表。
    pub fn to_bytes(&self) -> Result<Vec<u8>, GameSettingsError> {
        debug_assert_eq!(self.raw_servers.len(), self.servers.len());
        let raw_list: Vec<NbtTag> = self
            .raw_servers
            .iter()
            .cloned()
            .map(NbtTag::Compound)
            .collect();
        let mut root = NbtCompound::new();
        let insert_at = self.servers_index.min(self.root_fields.len());
        for (index, (name, tag)) in self.root_fields.iter().enumerate() {
            if index == insert_at {
                root.insert("servers", NbtTag::List(raw_list.clone()));
            }
            root.insert(name.clone(), tag.clone());
        }
        if insert_at == self.root_fields.len() {
            root.insert("servers", NbtTag::List(raw_list));
        }
        let nbt = encode_nbt_root(&self.root_name, &root)?;
        Ok(gzip_compress(&nbt))
    }

    /// 读取 `servers.dat`；文件不存在时返回空列表（与参考实现一致），不创建文件。
    pub fn load(path: impl AsRef<Path>) -> Result<Self, GameSettingsError> {
        let path = path.as_ref();
        let bytes = match read_file_limited(path, MAX_SERVERS_BYTES) {
            Ok(bytes) => bytes,
            Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(Self::default()),
            Err(error) => return Err(error.into()),
        };
        Self::from_bytes(&bytes)
    }

    /// 以「gzip 编码到内存 → 临时文件 → 原子替换」写回 `servers.dat`。
    pub fn save(&self, path: impl AsRef<Path>) -> Result<(), GameSettingsError> {
        let bytes = self.to_bytes()?;
        atomic_write(path.as_ref(), &bytes)?;
        Ok(())
    }
}

// ---------------------------------------------------------------------------
// LAN 世界发现
// ---------------------------------------------------------------------------

/// 局域网世界公告的默认组播地址与端口（Minecraft 1.6+ 使用 `224.0.0.0:4445`）。
#[allow(dead_code)]
pub const LAN_MULTICAST_ADDRESS: &str = "224.0.0.0:4445";
pub const LAN_MULTICAST_IP: Ipv4Addr = Ipv4Addr::new(224, 0, 0, 0);
pub const LAN_PORT: u16 = 4445;
const LEGACY_LAN_MULTICAST_IP: Ipv4Addr = Ipv4Addr::new(224, 0, 2, 60);
const MAX_LAN_PACKET: usize = 4096;

/// 局域网内一个已开放的 Minecraft 世界。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LanServer {
    /// `[MOTD]...[/MOTD]` 文本。
    pub motd: String,
    /// 发送公告的局域网源 IP。
    pub address: String,
    /// `[AD]...[/AD]` 中的游戏端口。
    pub port: u16,
    /// 可直接用于连接的 `address:port` 显示值。
    pub display_address: String,
}

/// 解析一条 LAN 公告：`[MOTD]描述[/MOTD][AD]端口[/AD]`。
///
/// `payload` 是 UDP 数据报原文，允许以 `\0` 结尾；`source_ip` 是数据报源地址。
/// 缺少 `[MOTD]` 时沿用参考实现的 `"missing no"`；缺少 `[AD]`、端口不是 1..=65535
/// 或源地址为空时返回 `None`。MOTD 中的 `§` 格式码与冒号原样保留。
#[allow(dead_code)]
pub fn parse_lan_broadcast(payload: &[u8], source_ip: &str) -> Option<LanServer> {
    let text = String::from_utf8_lossy(payload);
    let text = text.trim_matches(|ch: char| ch == '\0' || ch.is_whitespace());
    let port_text = extract_lan_tag(text, "[AD]", "[/AD]")?;
    let port: u16 = port_text.trim().parse().ok()?;
    if port == 0 {
        return None;
    }
    let motd = extract_lan_tag(text, "[MOTD]", "[/MOTD]").unwrap_or("missing no");
    let ip = source_ip.trim();
    if ip.is_empty() {
        return None;
    }
    let address = if ip.contains(':') && !ip.starts_with('[') {
        format!("[{ip}]")
    } else {
        ip.to_owned()
    };
    let display_address = format!("{address}:{port}");
    Some(LanServer {
        motd: motd.to_owned(),
        address: ip.to_owned(),
        port,
        display_address,
    })
}

fn extract_lan_tag<'a>(text: &'a str, open: &str, close: &str) -> Option<&'a str> {
    let start = text.find(open)? + open.len();
    let rest = &text[start..];
    let end = rest.find(close)?;
    Some(&rest[..end])
}

#[cfg(not(target_os = "windows"))]
fn bind_lan_socket() -> io::Result<UdpSocket> {
    UdpSocket::bind((Ipv4Addr::UNSPECIFIED, LAN_PORT))
}

#[cfg(target_os = "windows")]
fn bind_lan_socket() -> io::Result<UdpSocket> {
    use std::os::windows::io::{FromRawSocket, RawSocket};

    #[repr(C)]
    struct SockAddrIn {
        family: u16,
        port: u16,
        address: [u8; 4],
        zero: [u8; 8],
    }

    #[link(name = "ws2_32")]
    extern "system" {
        fn WSAStartup(version_requested: u16, data: *mut u8) -> i32;
        fn WSAGetLastError() -> i32;
        fn socket(address_family: i32, socket_type: i32, protocol: i32) -> usize;
        fn setsockopt(
            socket: usize,
            level: i32,
            option_name: i32,
            option_value: *const u8,
            option_length: i32,
        ) -> i32;
        fn bind(socket: usize, address: *const SockAddrIn, length: i32) -> i32;
        fn closesocket(socket: usize) -> i32;
    }

    const AF_INET: i32 = 2;
    const SOCK_DGRAM: i32 = 2;
    const IPPROTO_UDP: i32 = 17;
    const SOL_SOCKET: i32 = 0xFFFF;
    const SO_REUSEADDR: i32 = 0x0004;
    const INVALID_SOCKET: usize = !0usize;
    const SOCKET_ERROR: i32 = -1;

    // WSADATA 在 x64 上约 408 字节；用 512 字节、8 字节对齐的缓冲区接收。
    let mut wsa_data = [0u64; 64];
    // SAFETY: wsa_data 足够容纳 WSADATA，Winsock 2.2 是受支持的版本。
    let startup = unsafe { WSAStartup(0x0202, wsa_data.as_mut_ptr().cast::<u8>()) };
    if startup != 0 {
        return Err(io::Error::from_raw_os_error(startup));
    }

    // SAFETY: 参数均为合法的 Winsock 常量；失败返回 INVALID_SOCKET。
    let raw = unsafe { socket(AF_INET, SOCK_DGRAM, IPPROTO_UDP) };
    if raw == INVALID_SOCKET {
        // Winsock 错误码通过 WSAGetLastError 获取，而不是 std::io::Error::last_os_error 的 GetLastError。
        return Err(io::Error::from_raw_os_error(unsafe { WSAGetLastError() }));
    }

    // 需要和 Minecraft 客户端/其他启动器同时监听 4445：Windows 要求所有绑定方在 bind 前设置
    // SO_REUSEADDR 才能共享端口并接收组播；std 的 UdpSocket::bind 不暴露 bind 前的选项，
    // 因此直接用 Winsock 创建套接字，绑定成功后把所有权交给 std 管理关闭。
    let reuse: i32 = 1;
    // SAFETY: raw 是刚创建的有效套接字，reuse 在调用期间有效。
    let reuse_result = unsafe {
        setsockopt(
            raw,
            SOL_SOCKET,
            SO_REUSEADDR,
            (&reuse as *const i32).cast::<u8>(),
            std::mem::size_of::<i32>() as i32,
        )
    };
    if reuse_result == SOCKET_ERROR {
        let error = io::Error::from_raw_os_error(unsafe { WSAGetLastError() });
        // SAFETY: raw 仍然有效且由本函数独占。
        unsafe { closesocket(raw) };
        return Err(error);
    }

    let address = SockAddrIn {
        family: AF_INET as u16,
        port: LAN_PORT.to_be(),
        address: [0, 0, 0, 0],
        zero: [0; 8],
    };
    // SAFETY: address 是合法的 sockaddr_in，长度为结构体大小。
    let bind_result = unsafe { bind(raw, &address, std::mem::size_of::<SockAddrIn>() as i32) };
    if bind_result == SOCKET_ERROR {
        let error = io::Error::from_raw_os_error(unsafe { WSAGetLastError() });
        // SAFETY: raw 仍然有效且由本函数独占。
        unsafe { closesocket(raw) };
        return Err(error);
    }

    // SAFETY: raw 是有效的已绑定 UDP 套接字，所有权移交给 std，由返回的 UdpSocket 负责关闭。
    Ok(unsafe { UdpSocket::from_raw_socket(raw as RawSocket) })
}

fn ensure_lan_socket() -> io::Result<UdpSocket> {
    let socket = bind_lan_socket()?;
    // 组播加入失败不致命：某些无默认路由/容器环境不支持组播，仍可接收同端口单播/广播。
    let _ = socket.join_multicast_v4(&LAN_MULTICAST_IP, &Ipv4Addr::UNSPECIFIED);
    let _ = socket.join_multicast_v4(&LEGACY_LAN_MULTICAST_IP, &Ipv4Addr::UNSPECIFIED);
    Ok(socket)
}

/// 在指定 socket 上监听 LAN 公告，直到超时或收到 `stop_after` 条（`None` 表示不提前结束）。
/// 提取成独立函数便于本地回环测试。
pub fn listen_lan_servers(
    socket: &UdpSocket,
    timeout: Duration,
    stop_after: Option<usize>,
) -> io::Result<Vec<LanServer>> {
    let start = Instant::now();
    let mut servers: Vec<LanServer> = Vec::new();
    if stop_after == Some(0) {
        return Ok(servers);
    }
    let mut buffer = [0u8; MAX_LAN_PACKET];
    while start.elapsed() < timeout {
        let remaining = timeout.saturating_sub(start.elapsed());
        if remaining < Duration::from_millis(1) {
            break;
        }
        let read_timeout = remaining.min(Duration::from_millis(200));
        socket.set_read_timeout(Some(read_timeout))?;
        match socket.recv_from(&mut buffer) {
            Ok((size, source)) => {
                if let Some(server) = parse_lan_broadcast(&buffer[..size], &source.ip().to_string())
                {
                    let duplicate = servers.iter().any(|existing| {
                        existing.address == server.address
                            && existing.port == server.port
                            && existing.motd == server.motd
                    });
                    if !duplicate {
                        servers.push(server);
                        if stop_after.is_some_and(|limit| servers.len() >= limit) {
                            break;
                        }
                    }
                }
            }
            Err(error)
                if error.kind() == io::ErrorKind::WouldBlock
                    || error.kind() == io::ErrorKind::TimedOut
                    || error.kind() == io::ErrorKind::Interrupted
                    || error.kind() == io::ErrorKind::ConnectionReset
                    || error.kind() == io::ErrorKind::ConnectionRefused =>
            {
                continue;
            }
            Err(error) => return Err(error),
        }
    }
    Ok(servers)
}

/// 监听 Minecraft LAN 组播并返回在超时前发现的世界列表（阻塞调用；调用方应放在阻塞线程）。
pub fn discover_lan_servers(timeout: Duration) -> io::Result<Vec<LanServer>> {
    let socket = ensure_lan_socket()?;
    listen_lan_servers(&socket, timeout, None)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::path::PathBuf;

    static TEST_DIRECTORY_SEQUENCE: AtomicU64 = AtomicU64::new(0);

    struct TempDir(PathBuf);

    impl TempDir {
        fn new(label: &str) -> Self {
            let directory = std::env::temp_dir().join(format!(
                "turf-game-settings-{label}-{}-{}",
                std::process::id(),
                TEST_DIRECTORY_SEQUENCE.fetch_add(1, Ordering::Relaxed)
            ));
            fs::create_dir_all(&directory).unwrap();
            Self(directory)
        }

        fn path(&self) -> &Path {
            &self.0
        }
    }

    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    fn hex_bytes(hex: &str) -> Vec<u8> {
        assert_eq!(hex.len() % 2, 0);
        hex.as_bytes()
            .chunks_exact(2)
            .map(|pair| {
                let digit = |byte: u8| match byte {
                    b'0'..=b'9' => byte - b'0',
                    b'a'..=b'f' => byte - b'a' + 10,
                    b'A'..=b'F' => byte - b'A' + 10,
                    _ => panic!("invalid hex digit"),
                };
                (digit(pair[0]) << 4) | digit(pair[1])
            })
            .collect()
    }

    // 以下三个 gzip 样例由 Python 3.14 的 gzip/zlib 生成，内容是同一份手工构造的 NBT：
    // 根 compound 含 3 条服务器（图标、隐藏、旧格式条目、非 BMP 字符、NUL）及未知字段。
    // 三个样例分别覆盖动态 Huffman、固定 Huffman、stored 三种 DEFLATE 块类型。

    fn fixture_dynamic_gzip() -> Vec<u8> {
        hex_bytes(concat!(
            "1f8b08000000000002ff7dd6bbafe3d8610760de99b933b333b33b2ed267ea1018f12191a29b0dc5f74b94489114d5517c4b",
            "7cbfa9c65ba4489000a9d6860b03dbb9b25d19700207719f7f21a53d9bc65daa18c8e6dcb9b34e112047e0e1d1799160f1fd",
            "ce2b08fa0c7ad186cd1036ed2b08829ebe849e155e1e426fc5b94aa7307bb70dbbb16cae2fa12769057d91fbef93c781f745",
            "d881c9a95f164fff86cef5e595490ed8993d0b3763b696a13005c4491d2cf200b74aad8dc74565cf265768370dbf32295fed",
            "f0446f9475c4b7dce093672a11474fb830a84b5dd7a57d3ba01e5d9ab04f767b3440e36da3f5e6325671eb96c9bdddb9c295",
            "cb95e9c40e5a1b6ef26d6ec0fe3a622b832cf9abb38a8450c66cf448260a1253fe6e3ec20e336cbb1de231ad8bd962bdc377",
            "44c1e7526b1299d16f17176910e7180ee9ab7a0be45c589ee9826e5ccc59056c6333113c1e56f1f2b21f76934d5e75e28855",
            "dae48ebe5c88958ef8c2bc1f12ae322a6b13d1a9d05a8b462a4e542a271ae12e3d38dbe2173a36516fe3f1f37e3ce0013ff8",
            "2b57e90e8449d572a50e365c5ad39ecdd559c12e9b842d752cd66a990cd986edcf2b6f1d0bfd894f37b7e3fa42e6d66c22ee",
            "a230288f6877c81989b45ae90c3c92b1c37c153bab3d721736930797e9d53aa033edbaa7ce64c0947b22e72ef632e003093d",
            "200e114bb7687dde4e0e65d3bdd6eaf369d31c114ba874545fe5dc556c8cd565df697022f6c21452c1e222cfbe9471b8b7c8",
            "e1fa88dab8cfd4161d5283894778baebf4d122d2edca410b753c0e9e940ba5763bf393dec76cb92b0f7408277c73a06a3177",
            "c9448ad5e5113f51170d4b17a1819c68979b768381f95cef2d8f726bac8c7525964a6fad8bc3b8db64ca2423291d33f9168d",
            "d4522202a6623a6fe99211df1db9849e6d32253273326e472adfaf4fcb46bf7973a85672b3c7420931a78bd01c1a874d98ab",
            "d43b9b4ea9ce8bab7ad1d71ee1d3c56e9531a985fbac2f22e66caf22710a494f1becb5b568d5663b1de9dab9997cb945b465",
            "c65ef87abf4cf556a562bee3c780f4e1541acfe295454f7046950e6261dea63a2cfc756f600196e8ad361c5689bab4915c1e",
            "9cfe24647ca14e1e376edb8829f4dc5c0454c4d5e6ba14b22311899182db98bb4e15348183ddcd5d1c9951eff7c899ed4e98",
            "23357b7c4f96427e077de1f97e58758770eafa266cefeea0e7491a046101bd82ee4167e3bd84de8081b26ffc70e7f957e85d",
            "d27555fbc3c5229cbcbccac2f7693178591a2c2a30fafe9656afa0e745d8766170073d8b322ffeee1eba6fbc2e2dbffc6b08",
            "7a0d3df7cbbee8da0738c0057d07ca8fc00541cfa0577edf7665ae9645fc15f4589e436f1e3bd9b23f67e197fff9d8fd047a",
            "fdd86d2665d37d05bdf8feff66eec287bd7f00dd3d79faecfef98b979fbd7afde6f32fde42df2bf5f9879ffcfcdbbffbdb77",
            "6a187bfefc68d45b1423df23e087fe105bad08e2ff7c17b0fab3ece3828317436fc1161fbef9ed1f7efb8fbfffd79f7dfbf5",
            "4fffbcf75f7cf8f5dfffc7afbe7ef7c76ffee58ffffcd5bbdfffe6c7df7efd0f8f8ff8419579f3fbefbf995fe69f20bcff77",
            "1aebcbabaae2647dd65902196c0bde0cb129ac91be364d6a332696b221d0b3c74958ee6a0c814eaecb8a5879de8b349924aa",
            "be6e4353de907818ca3ad527ce5660cac2b098393bedc40d75cdf6168b14beb595faeee8c9ab26b2b722d7348e2713fdc53b",
            "e8c82d4c768b293b5bba324d7ebcdf20557cb248e25ad83cdea69eb5c7f14be188c490c7e70d5d77670d9ecbd87360b8eafc",
            "2d8d7579220a23929adcb2cf9380e3865b6a89eb5b5b6cb73851ba0a8c76c5455150a2f2b6cc6aeead0345f7a1c193b7aeda",
            "1b6b7a880f12bd42bc132ba0d951ddac6ee3f1c80868eeed84051147ca966c0243a4092c08246dddc5b6c6d345be3f6ca68b",
            "ab0bf4fa72d91d985b7e3635b16b9d93b8ac434b1398bab64fd2aa4d4fe6f636fbb10e8f57cfdccae3788e74fa5646ee61b5",
            "bae41687d5c9e9b0c3b024b785559f851ebda85a4fa1a6223ad96baa6ccfda0269b358e087393158bccb229f65fb39310572",
            "6e724dc556c551a66e6d9eca32b22c4fda6639b50773bde8821d47cc6db9db918b3e324578793bb90c7fbb3a0abd9c7bc7d9",
            "f048e6ea3cbc8a4249236a7f2fc02bd4f7459568234be51659b633e93175b6fc824cd3adb99933cf5084b6b15d01ab8283ca",
            "6fcaca72c56513bb86364fe7704b0d9793a14ac3e0855b782ec2a3b9c4d3ecc0a255e49a3a8ac6578b5f76d7c05dc0657392",
            "c9310f5d8b248bc653e15b7d8d78ae9fa23d83b5d7d063986e8a0d8e98ea4c559065ee48ebb9ce1249bae1b9abd2f8d81806",
            "09b7beceaca6a6d0f515dc85864061b37bdc70736acb0b7cea2c9be66ed7a3c651cb3010955575def1148e9ccf82b2aac383",
            "c2c2d78b6e2c86c456399848126d4f4fd7d35ee69ada3af268e19b0a4717c5e128e075e4ecd569f40275dda7ee5e11fafe14",
            "68d498078e8163f1d5649032748c2d82441793c3db8b7fa4a8a27625a2cf82e38120b2faa450e04412726c3786fa066d2ec1",
            "89deb463b46797637555e41b96d9223955975814672c73940536d4fb1d4135e7ed061feb7cbb5daedb60cfafd1f1e8d0ec94",
            "1c24181bdbc361c1ce174765d678e00b325e7a3ab7c666cfe3e565e59b32435d526d0ff7b1a530d42a8ed51d3c5edc9dc456",
            "d5c1e190dc33647691e786c3635568ebca389c7c85e892e34ee6dbcef5d5f570f5ed3d8646a9b1b91581bdd36eb7303518ac",
            "49cfce9accaba3b8ea2ebe63ae56d7d295d75399f82cd30ec17681d4a9ef2e16e0d8b663f0bebcc8d28c5e2c8118cb341484",
            "09bdda128cf6d54e5fae6b4f03285599a60194fc1d470294ec05330294287468004acc94da0025cc3ff300a5d39625014a27",
            "4ec2014ad2669d0294a82e3a00949651a40094d2a32e02944c9bbd01942406ce004a1c5a0600a5a177cf00a5d8d12580d2f1",
            "ac9000256b872200257ace7d80d23c070940a94e3c1ba0543ac212a0641bcb25404922c702a0b4697a1fa05425e72340a90f",
            "f40d402995c409a0c4af8602a0c48fc805a08474a50e50aa4eea02a004e8c5004a80de1b4009d01b019400bd064009d02b03",
            "9400bd224009d08b009400bd054009d01b039400bd124009d0bb0528017a37002540ef15a0b4a1fe9f80bd7b088db20ba1d7",
            "595a84e8ab871a7b093d2dfa0c7a0daadf7d95166d1a84afa0cf1fe3d42aae4539166fa0a769f0313ebffb54a0efcbbb8ff5",
            "dd53e83e0b873003edbf82408e7fd69465c73d64f953e8c5c3a93d2d0b30f6e22598e79dc1bcb71fbef9a73ffce2271f7ef9",
            "ebc73c7b01dd9f3fe5e853e8eebbd720a9fe37b1efc013fffba1fd062c0749fde72407e5fed31bfdd78f3e359e40f7ed4342",
            "ffe93d38044459e9755f7e0cf5e7c1c738ffdd93c7759f4e0ae006bd7c78d9871300e8fdcbfa4fcffe0dfa1f03c6fcf6710c",
            "0000",
        ))
    }

    fn fixture_fixed_gzip() -> Vec<u8> {
        hex_bytes(concat!(
            "1f8b080000000000040ae36260e064602f4e2d2a4b2d2ae662606060e66060c94bcc4d65e0f7a82cc8ac48cd51f04b2d29cf",
            "2fcae66060ca2c60e0cb4dd6cb8048e8e5a59600156726e7e731b738e6fa9b643b67841825b924b9570555869aa4ba57a498",
            "45f994859a8768177b17fa9647e817845506bbe6f956f91a673b67ba15041867f817795ba4b915bb96259b275966789427ba",
            "67391b465a665be487558518263ae6076b279b97041aa618a6fb15f996069ba4fb188756e57895869544ba67bbe67a5744b9",
            "94f916a73ae5fae50669275ba4b9140499e7bb65879ba6b9a77a198519469867781ba45b2607544668873b97f9950418243a",
            "17471a85791406180798e5b9e57a16079be50495fae96779967954a66ba73a66fb54a578e5ba9b2439e63916451a859ba6b8",
            "148539a769978798a69b6405960554849967fb9b451815f8564496277be57914f81b24bb57069665b8160415843aa53966ba",
            "1787ea1779e64559667a65f89a459a246ae7f8196739a6071b263a25ba5506968718a7b895259b467a978498055b167a15f8",
            "948569e7875604bae4fa547a1b653965b8e4fb1ba5fb167a99a7ba14b9942699265aa4bb9746b9653a5545586499e7865606",
            "1b44eae70559269a1507182419a4f9167a970419a779198554667b94841647b866b9e47895453a97fa14a638e6f866075a26",
            "99a738e7079ae5ba668599a4b8a5781a8618849ba57b56a55924f955845b863996fa16fb57463915451884ba17f81bfa9be6",
            "ba667b140599660596f86a677894ba57a45aa6e8677955267be6b81a27eae76a1746188619273b17863aa65a96051ba71967",
            "0694f897879a65fa99861be6f9944794257ae6bae7fb5625b955f897a6bbe407e48738a66a67b8158558167ae4469a6778a6",
            "fb984418475966f91a65eaa70619443946ba560494051925bb96269a447815079906591478e47b97865ae485940738e57857",
            "7819643aa63be7fa19a6f9e47b9aa538173897249a449aa7b99544b86638568699679ae5045704554558e6065a449914f957",
            "2556a6fa147815051aa57a1a045764b917851485bb6438677b96863b95781724e967fb64f95b249a253be60598e63867861a",
            "27bb247b1804578699a67954a49a27fa96855984ea17fb14f955443816865705bbe5fb19f89ae4b864b915069a64fa17fb58",
            "a6bb95b895a798276b677a96277964bb184669e758e6871b841a253a1584e8275b940619a51865f817fb96859866f8988419",
            "e47a95859746b9e7b8e5f95424ba96fb15a739e7f9e706eba758a6b916065be4bbe74498a579a4791b8719455a647a1b6668",
            "a7045445ea473897fb97061a24b9944419857b16051a079ae7bbe73232f0252627a7169484a456949416a516333232b06564",
            "a6a4a4e6317031b002058b123918788012f9a545c9a90189c9d90c0a19252505c556fafaa91589b90539a97a997965893999",
            "29fa054059bdaacc022e06b6bcd4e292d414460696b49cc4f4ffac0cac45892599f9f60e0c0cdc0c6cc9f9a57925c5a08203",
            "8819fe03413d103330b0307025971697e4e7fae4e7a5373040001b030f44d025bf342927d5fe0b449889811b221c9c915f54",
            "d2c0c00ee33b5596a482cc166060646266616563e7e0e4e2e6e1e5e367809552bccfa62f7fded9a1e0939a9e985c0929a3f8",
            "0d8dccf50c80d0d0cac8d4d4cc0c235c80ba3973c01a4212d319f881463c5bb0e7e99efe27fbe73e9f3a136eb6c8b3addd2f",
            "d64f5578bb60efdb5d0d0a4f764c7b3eb507628540414e62a51e2ccc92f373a10521eb1d47a3d2fc6c1f1f63f3c2247f1733",
            "83b2b0506da7b2f460770b83d2c2e0604ba7f28c506f2733c3a444574fa3dc485f6733c38ac848170fa3fca4400f47f38c0c",
            "1f7f8be2d4602f2773e3d4542f7fcbd28c703f77e7fcbca050e7ca9ca8000f27cbec9cc0501783bce4503fcfd29288442fd3",
            "a2b4303f0fd7a2a2f0442fb3d2acc4107f83aad48c00fd8a9ca4507fef8a8ae4f440278382f4a85073b3ecbc3037e3e2ccc4",
            "d04063e3acbc700fb3b2dcf42427c7c292245fedcafcf4c4706ded8292643f47a392dc0c0ff77283cc605793d2dc8c1457d7",
            "b2aacc500f8baae23c3f3f63b3fc486f6dc392bc2c6f6f43b382443f67d3cad2d0104bc7d2d42037f3aa9282c0200bc7b2f4",
            "104f475383c4281777c39c081f27d3aaf288086777c3dcc400777db3f4346f3ff3a294200f4733a394144f5f8b92f4305f37",
            "c7bcdcc010a78aac487f77478bacac8010e7aadca4605f8f92e2f0280f93c2d4505f77e7c2c2b0284fd3e2cca860bfaacae4",
            "747fedf2ecc4603faff2f2a4347fc7aafcb4c81053d3acdc5057a3c28ca8900023a38cdc3077d3d29cd44447fd82e2446fcb",
            "8abcb4a8300bcbfce2245f7d83e29c7477b7b2ca8c2017e3929cb4641797d2ca8c6077f3caa25c5f1f23d3bc082fcbaae2dc",
            "4c2f2f0393fc285f27938ae290600bfd92940057b3cae2fc800073fdd2b4600f6d93aaa84867b7aaec706f4793cad2f07027",
            "37839c487f376dd3b4544f5fb3c2e440776d53c3e4640f1fb3e2b4501f57fd9c9c8060c7f2cc703f377df3cc4cbf60a7ca9c",
            "c4206ff7e2a2b04877a38294101f37a7fc82d0480f93a2f4c820dfca8aa4543fcbb2aca8201fcfb2b2c4543fedcabcd48860",
            "13e3cc9c1017c382b4c8607f43c3f4ec50379392ec94487dedfca2282ff3f2dcd4c85073f3bca2441fedaac2ec3437d7d28a",
            "b44067a3e2ecd44467e7928af42057b38ac21c1f6f0393dc704f8bcac29c0c4fcf2ae3dc481f47e3f2a2a02073ede2647f67",
            "d38aa23c7f7f53ed92d420774ba3cac80827d7cacc302f7de38a92d03047d7aaec085f574b93d4140f6fd382a400374b6383",
            "a424776fd3c2d4106f17edec2cff20fdb28c301f576db38c0cdf40c78aeca8402fd7a2c2d00837c3bce4606f57c7bcbc9008",
            "77e3c2b4f0409f8af2c4141f8bd2ccc8406ff7d2d2a8145fcbf2dc94f02063a3f4ec606783fcd4f0203f0383b4ac6057e3e2",
            "ace4084bcbbcc2484fb3d29c94881033b39cc2286f4b608b24d5d5a5a43cd5dfc9b0282b25cad1a9b83c2dd0c5a4bc20dbdb",
            "abca2827ccc3bca2202bddc3a3d22827dc5bdfa8ac3030c0ccb228c9cfc9b8bc30d7cfcfc4a23825d0cdc2b03c22dcd1a522",
            "23c453dba8bc382444dfa5322bdcc7d9c23825d9ddcb383fd1dfd5c2a83231d1cdcba42039d8cbd9322bd33750bb343dd4db",
            "d9d2343ddd2740bb3c2b32c0d3a5a02024dcd5203731c8cb453f373728dccda82035ccdfbbbc2c2ad9dbac242322c0cbadb8",
            "2432d9c7a22c3b392cd0c8302d33c8a92a2f252cc0b7aa2a3533c8d9a8283329dcc23cb720c2c3b4242b393cd8d4343b3fd2",
            "cba2223f23d9c5b9b82cc54fdfa0303339525f1fd86c0b70362ecdcff2f2ac34cc0a75372bcfcf4c7577af30cc0ef3d4362c",
            "2d08f037b1284cf405164a0539bebec0422939c0d51c582885e93b97030b254bc3b22260a1e45c9119062c948c9293dc8085",
            "52949f8b39b0508a72f53406164a9e4e1699c042c9b2242d04582899a4a579030ba5cc087f0f60a1141ce652052c943c9db5",
            "73808592ab617e0ab0502a2b8d4c02164ae9e1fe9ec0422922c9db1c58288506181a000b25c7cadc6460a154599992012c94",
            "0a3312c38085527eb8bb09b0500a0b323101164a9ee6e579c042c9a9a83419582815642445000ba5d2147f2760a194e9e951",
            "012c94dc4ccbf28085925bb94116b0503228c9f707164a05513efac0420958f41a010b2560d15b052c9480456f1ab0500216",
            "bd41c0420958f47a010b2560d1eb012c948045af01b0500216bd79c0420958f4a6030b2560d1eb092c948045af1fb0500216",
            "bd4ec0420958f466030b25274b3c152c23a8d2c82f4965e0cec9cc4b35e40291461c0ccc79a5390cdc40e24043665e71664a",
            "2a17032fa43a0dcdcbcecb2fcfe36160ce4c01579fffa180010614c0242333036b4e6a596a0e90adc500acc7398bf2f34b5c",
            "41753933033ba8d59e999f079463e700aa4b4c02aae37fb660e7d3b5d39faddb0aa9cfd8195893a0f5283303e37f6e604d85",
            "a8b1198136fe03b17980da813535bc26070256a88b7ed543194c0cacc5a01afab71eb0119096939f58620faed4d952c0d5f9",
            "0126883e684b01483170801c0b6a010045e50b7fb39c66000003c6fcf6710c0000",
        ))
    }

    fn fixture_stored_gzip() -> Vec<u8> {
        hex_bytes(concat!(
            "1f8b080000000000040a01710c8ef30a0000090007736572766572730a000000030800046e616d65000f4879706978656c20",
            "4e6574776f726b0800026970000e6d632e6879706978656c2e6e657408000469636f6e0384416d4f346b4368543262446247",
            "7a5279553465477864365a4c765537542b734b714d77582f70567953456e4d7a4d336b436946705033684f724b3866467345",
            "766337623968487761476a433159396b386f567a543161416f532b63377451316431674e724d755334674c33557a6c4a7556",
            "7459476b456d4b785a44764d7365426d4e6d522b633866447052376f466b57356647654a3256315837684b30673963507958",
            "2b5743764e7450306143735932564871503350366e466d497353366c52754e2f6a49764879672b65416b4c7a644a6d473462",
            "416e4172593257356444725643662b77543567346a5176507856376b4f365832704d785977634a6e48704f30634779517668",
            "4570527055426641694773552f72496e5a39694a684d365934612b6c4e336a41675331614261467951775433644676633559",
            "4b7454365339714a704c76562b6f557851446d4c794b326a4268446f4f32674d714a376544724475623561386747755a4669",
            "427a58386a376d55795330592f6e523961367350306230664d714b745233664a3254796b4874557358456a446c4a76594375",
            "4c7164416c4d6b5139623764436f51366d456a563464466449315430573667497a6638624e7857395641754d734f795a4272",
            "58305547704f314f356d456b487252356a51744d2b68487547786539642f6a4a7963496c4533612f6d2b7158315633634371",
            "5541653976533366336950744f775536694e3557316e4c77587661496d476f4d7a6246784f7567446f506f5441652b684672",
            "543971486d59376849674c3458335a396a4d32692f6552305a41594578507652326345756134584a735235523870486f4b75",
            "55386e547750426c4b784a30694167436d4e31664c6f49366443704374613459376646745845684179563769366c5378527a",
            "58396d51385a34724f7a6179654c704a72513265493053786a47725472574468436b49755742744b70622f6b4c6a4f386136",
            "63416e50356c436955336344634830537956356648786537614d765638552f734c724e78584171577a53466f4e304d346c44",
            "6a46715134694f734c3967467446776437632b69497762486b44315a2b6c396f57305532614270542f63387552326432684f",
            "734d765435684c3456306d4a7657755a476c466e4c786145774e7366436e4f6d532f643966457153386f476c58366648664b",
            "3356325938694b31682b64507a592f5843774f7551306244745a32574972513351376f476d01000e61636365707454657874",
            "757265730101000668696464656e000a0005657874726108000c7265736f757263655061636b002068747470733a2f2f6578",
            "616d706c652e696e76616c69642f7061636b2e7a69700a00066e6573746564010004666c6167ff050005726174696f3f4000",
            "000b0006636f756e74730000000300000000ffffffff7fffffff000004000a637573746f6d4c6f6e67800000000000000006",
            "000c637573746f6d446f75626c653ff400000000000002000b637573746f6d53686f7274800007000b637573746f6d427974",
            "657300000010000102030405060708090a0b0c0d0e0f000800046e616d65000de697a7e78988204c65676163790800026970",
            "000f3132372e302e302e313a323535363601000e6163636570745465787475726573000800096c6567616379546167000fe6",
            "97a7e6a0bce5bc8fe4bf9de79599000800046e616d650014e6b58be8af9520eda0bdedba8020e4b896e7958c080002697000",
            "10706c61792e6578616d706c652e636f6d08000469636f6e05dc4132756f6b4c4c333771624f4436307656552b4276675347",
            "38307571535339427768554b42363162614549326d594d4336317859594448326f625148413768684c4f387365534a423733",
            "65654a4f397568574e47436f6e525543796c5a504842396b6c515544306e63554e49757458614a357266564e484572725761",
            "4a36756a61544f307a6568502f786c62554f4b7878636751423070675a5537366b6e564633736961555133336a6e57483676",
            "6d676242417174624d2b796f6761572b2b7074634e4132746d684847773069534534756d68644545767a695548387a736e4e",
            "4e33366f594b2b31746e6a4b4b313670614e433579755554394175655246377a74705152384176675449413530615a444731",
            "6c584c42357a7758584347316d6150472f3667664b4e37726452484136326464494d387467564d46416e6d515442786a594f",
            "4741386a6a5054437a6d62534d487473575a48347165554d47437171565a493573695a534e7a7963674f2b776b61534e4a77",
            "7762664f417a6f66595435356a6d55453271685a54503232686d564735756c6561412f7073614b39786e665a5638396f7362",
            "4d2f30736c674746767968524433746c6663444475796853473779726d4d4c32356e584a397a736d694a4a30346f5a4d4234",
            "78735453382f746450453679736f5050372f756653482b347a5a5943467a6b574b4134797557574246306c594f462b356665",
            "494d36716351472b35316363484c367366554c452f6c6c5053417769574e462f3769694e5342796c61524b47737256594732",
            "7064544c46426f7055594834726759524d797862654e39766a5a524c49767661654e2b796e6558533433696c544431706659",
            "534f3131676b554634746b64592f2b6f725a4a37776d65595537376e72614c2b7a716b664645757866514332736b65614343",
            "74786752453678716c4c4b30346d57493879716c6849497a336d594c413377725252372b73634f433578726e4f4f352b7465",
            "5247393279595842457969564a2f337874555641457a6b584d4539346564484b35706250463933306262474b357165544b44",
            "2b6b6a4f522f7668564c452b3668684d5141786b5a514a457271555846316e63534b45416e6e54584733716657514c787761",
            "644c38756959514b4775755a644d39776d6457523332676b5343306f6557524e3030666a534533736a635839396e71594936",
            "756c64585436366c715a4b397970696545447477654f4231726a645a414273776651443477706b4b4a7a326c56483778706a",
            "67484879326c574b2f3276715150363972624e423377716d4e4e34387364514638317758574144786854492b32777354542f",
            "44796a574c4338336463474a336f614f453832796161464a347063534a43396a694d512b7567554b43393567674c502b776a",
            "595049447070545745306d61524a442f6d6d525746327065564f4b77765a634b36746858504a46737459634c38766b635651",
            "3231666952427a6e6456504d7a7a65695243327269625738376d70584835746a63575335356b6f594a38786f686344437376",
            "644e2f30716963592f2f727665504333756f6a4a4979316a554736776f6965474778316b56492b317570504f343871614d41",
            "3275706c4d4d33377163504537307656562f437767534739317672535339437869564b42363263624649326d5a4e44373178",
            "595a4549336f625149423869684c4f397466544a42373466664b4f397569584f48436f6e5356447a6c5a5049432b6c6c5155",
            "45316f64554e49767559624a357267574f4945727258624b37756a615550313065685041796d63554f4b7979646851423071",
            "68615637366b6f574734736961565234346a6e574937776e676242427275634d2b79706862582b2b7075644f4232746d6949",
            "48783069534635766e6864454677306a55483830746f4f4e3336705a4c2f31746e6b4c4c323670614f44367a7555542b4276",
            "66524637307571525238417768554a41353062614548316c584d4336307758584448326e615047413768674b4e3773655349",
            "41363265654a4e387467574e47426e6d515543796b594f47423901000e616363657074546578747572657301010006686964",
            "64656e010800046e6f7465000b6c696e65310a6c696e65320800036e756c000b6e756cc080696e736964650a000d6e657374",
            "6564556e6b6e6f776e0c000369647300000003ffffffffffffffff000000000000000000200000000000010300056c657665",
            "6c0000002a00000a0009726f6f74457874726103000776657273696f6e000000070800056c6162656c000fe6a0b9e5ad97e6",
            "aeb5e4bf9de795990700056279746573000000030001ff0b0004696e74730000000300000001fffffffe000000030c00056c",
            "6f6e6773000000030000000000000005fffffffffffffffa7fffffffffffffff02000573686f7274fb2e050005666c6f6174",
            "3f000000060006646f75626c65c002000000000000010004666c61670100040008726f6f744c6f6e670000011f71fb04cb00",
            "03c6fcf6710c0000",
        ))
    }

    fn server_compounds(gzip_bytes: &[u8]) -> (NbtCompound, Vec<NbtCompound>) {
        let raw = gzip_decompress(gzip_bytes, MAX_SERVERS_BYTES).unwrap();
        let (root_name, root) = decode_nbt_root(&raw).unwrap();
        assert_eq!(root_name, "");
        let Some(NbtTag::List(items)) = root.get("servers") else {
            panic!("root should contain a servers list");
        };
        let servers = items
            .iter()
            .map(|item| match item {
                NbtTag::Compound(compound) => compound.clone(),
                other => panic!("unexpected servers element: {other:?}"),
            })
            .collect();
        (root, servers)
    }

    #[test]
    fn options_parse_colon_equals_values_and_preserve_unknown_lines() {
        let text = "\u{feff}# comment line\r\n\r\nfov:0.5\r\nrenderDistance:12\r\nlastServer:host.example:25565\r\ncomplex:a=b:c\r\nempty:\r\nspaced:  value with spaces  \r\nunknownKey:value\r\nunparseable line\r\n#trailing:comment\r\nfov:0.75\r\n";
        let mut options = parse_options(text);
        assert_eq!(options.get("fov"), Some("0.75"));
        assert_eq!(options.get("renderDistance"), Some("12"));
        assert_eq!(options.get("lastServer"), Some("host.example:25565"));
        assert_eq!(options.get("complex"), Some("a=b:c"));
        assert_eq!(options.get("empty"), Some(""));
        assert_eq!(options.get("spaced"), Some("  value with spaces  "));
        assert_eq!(options.get("unknownKey"), Some("value"));
        assert_eq!(options.get("unparseable line"), None);
        assert!(options.contains("lastServer"));
        assert!(!options.contains("missing"));
        assert_eq!(
            options.entries(),
            vec![
                OptionEntry {
                    key: "renderDistance".into(),
                    value: "12".into(),
                },
                OptionEntry {
                    key: "lastServer".into(),
                    value: "host.example:25565".into(),
                },
                OptionEntry {
                    key: "complex".into(),
                    value: "a=b:c".into(),
                },
                OptionEntry {
                    key: "empty".into(),
                    value: "".into(),
                },
                OptionEntry {
                    key: "spaced".into(),
                    value: "  value with spaces  ".into(),
                },
                OptionEntry {
                    key: "unknownKey".into(),
                    value: "value".into(),
                },
                OptionEntry {
                    key: "fov".into(),
                    value: "0.75".into(),
                },
            ]
        );

        let old = options.set("lastServer", "new.example:25565").unwrap();
        assert_eq!(old.as_deref(), Some("host.example:25565"));
        assert_eq!(options.get("lastServer"), Some("new.example:25565"));
        // 只折叠被 set 的键的旧行；未触碰的重复键保留原文，但 get/entries 取最后一行。
        assert_eq!(old.as_deref(), Some("host.example:25565"));
        let output = options.to_text();
        assert!(output.contains("# comment line\n"));
        assert!(output.contains("\nfov:0.75\n"));
        assert!(output.contains("\nfov:0.5\n"));
        assert_eq!(output.matches("\nfov:").count(), 2);
        assert_eq!(options.set("fov", "0.5").unwrap().as_deref(), Some("0.75"));
        let deduplicated = options.to_text();
        assert!(!deduplicated.contains("\nfov:0.75"));
        assert_eq!(deduplicated.matches("fov:").count(), 1);
        assert!(deduplicated.contains("renderDistance:12\n"));
        assert!(output.contains("complex:a=b:c\n"));
        assert!(output.contains("unknownKey:value\n"));
        assert!(output.contains("unparseable line\n"));
        assert!(output.contains("#trailing:comment\n"));
        assert!(output.contains("spaced:  value with spaces  \n"));
        assert!(output.contains("lastServer:new.example:25565\n"));
        assert!(!output.contains('\r'));

        // 旧式 key=value 兼容读取，写回统一为冒号，值内的等号与冒号不丢。
        let legacy = parse_options("fov=0.25\nrenderDistance=4\nlastServer=a=b:c\nversion:3465\n");
        assert_eq!(legacy.get("fov"), Some("0.25"));
        assert_eq!(legacy.get("renderDistance"), Some("4"));
        assert_eq!(legacy.get("lastServer"), Some("a=b:c"));
        assert_eq!(legacy.get("version"), Some("3465"));
        assert_eq!(
            legacy.to_text(),
            "fov:0.25\nrenderDistance:4\nlastServer:a=b:c\nversion:3465\n"
        );
        assert_eq!(legacy, OptionsFile::parse(&legacy.to_text()));

        // 新键追加到末尾；remove 删除键的所有行并保留其它内容。
        let mut appended = OptionsFile::new();
        assert_eq!(appended.set("lang", "zh_cn").unwrap(), None);
        assert_eq!(appended.set("lastServer", "a:b:c").unwrap(), None);
        assert_eq!(appended.to_text(), "lang:zh_cn\nlastServer:a:b:c\n");
        assert!(appended.remove("lang"));
        assert!(!appended.remove("lang"));
        assert_eq!(appended.get("lang"), None);
        assert_eq!(appended.get("lastServer"), Some("a:b:c"));

        // 非法键值不会修改内存中的配置。
        let before = options.clone();
        for (key, value) in [
            ("", "x"),
            (" bad", "x"),
            ("bad ", "x"),
            ("#bad", "x"),
            ("a:b", "x"),
            ("a=b", "x"),
            ("ok", "a\nb"),
            ("ok", "a\rb"),
            ("ok", "a\0b"),
        ] {
            assert!(
                options.set(key, value).is_err(),
                "key={key:?} value={value:?} should be rejected"
            );
        }
        assert_eq!(options, before);
    }

    #[test]
    fn options_file_load_save_is_atomic_and_validates_keys() {
        let dir = TempDir::new("options");
        let path = dir.path().join("options.txt");
        fs::write(&path, "lang:zh_cn\nfov:0.5\n").unwrap();

        assert_eq!(
            set_option(&path, "fov", "0.75").unwrap().as_deref(),
            Some("0.5")
        );
        assert_eq!(get_option(&path, "fov").unwrap().as_deref(), Some("0.75"));
        assert_eq!(get_option(&path, "missing").unwrap(), None);
        // 文件被完整替换而不是追加，且不留下临时文件。
        assert_eq!(fs::read_to_string(&path).unwrap(), "lang:zh_cn\nfov:0.75\n");
        let names: Vec<String> = fs::read_dir(dir.path())
            .unwrap()
            .map(|entry| entry.unwrap().file_name().to_string_lossy().into_owned())
            .collect();
        assert_eq!(names, ["options.txt"]);

        // 失败的写入不会破坏已有文件。
        let before = fs::read(&path).unwrap();
        assert!(set_option(&path, "bad", "line1\nline2").is_err());
        assert!(set_option(&path, "bad:key", "value").is_err());
        assert!(set_option(&path, "", "value").is_err());
        assert_eq!(fs::read(&path).unwrap(), before);
        assert_eq!(get_option(&path, "bad").unwrap(), None);

        // 保存新文件（自动创建父目录）与多行内容。
        let new_path = dir.path().join("new").join("options.txt");
        let mut options = OptionsFile::new();
        options.set("fov", "0.25").unwrap();
        options.set("lastServer", "mc.example.com:25565").unwrap();
        options.save(&new_path).unwrap();
        assert_eq!(
            fs::read_to_string(&new_path).unwrap(),
            "fov:0.25\nlastServer:mc.example.com:25565\n"
        );
        assert_eq!(OptionsFile::load(&new_path).unwrap(), options);

        // 覆盖已有内容（Windows 走 MoveFileExW 替换路径）。
        options.set("fov", "0.5").unwrap();
        save_options(&new_path, &options).unwrap();
        assert_eq!(load_options(&new_path).unwrap(), options);
        let names: Vec<String> = fs::read_dir(new_path.parent().unwrap())
            .unwrap()
            .map(|entry| entry.unwrap().file_name().to_string_lossy().into_owned())
            .collect();
        assert_eq!(names, ["options.txt"]);
        assert!(!new_path.with_extension("txt.tmp").exists());
    }

    #[test]
    fn missing_files_are_empty_and_not_created() {
        let dir = TempDir::new("missing");
        let options_path = dir.path().join("options.txt");
        let servers_path = dir.path().join("servers.dat");

        assert_eq!(load_options(&options_path).unwrap(), OptionsFile::default());
        assert_eq!(get_option(&options_path, "fov").unwrap(), None);
        assert!(!options_path.exists());
        assert!(ServersFile::load(&servers_path).unwrap().is_empty());
        assert!(!servers_path.exists());

        // 实例隔离目录：按版本子目录创建。
        let nested = dir
            .path()
            .join("versions")
            .join("1.21.3")
            .join("options.txt");
        set_option(&nested, "lang", "zh_cn").unwrap();
        assert_eq!(
            get_option(&nested, "lang").unwrap().as_deref(),
            Some("zh_cn")
        );
        let nested_servers = dir
            .path()
            .join("versions")
            .join("1.21.3")
            .join("servers.dat");
        let mut file = ServersFile::new();
        file.add_or_update(ServerEntry {
            name: "Local".into(),
            address: "localhost".into(),
            ..Default::default()
        });
        file.save(&nested_servers).unwrap();
        assert_eq!(
            ServersFile::load(&nested_servers).unwrap().servers(),
            file.servers()
        );
    }

    #[test]
    fn crc32_matches_standard_vector() {
        assert_eq!(crc32(b"123456789"), 0xCBF4_3926);
        assert_eq!(crc32(b""), 0);
    }

    #[test]
    fn gzip_compress_roundtrips_varied_payloads() {
        let mut payloads: Vec<Vec<u8>> = vec![
            Vec::new(),
            vec![0],
            b"hello".to_vec(),
            b"abcabcabcabc".to_vec(),
            vec![b'x'; 70_000],
            (0..=255u8).cycle().take(50_000).collect(),
        ];
        let mut state = 0x1234_5678u32;
        let mut random = Vec::with_capacity(40_000);
        for _ in 0..40_000 {
            state = state.wrapping_mul(1_664_525).wrapping_add(1_013_904_223);
            random.push((state >> 24) as u8);
        }
        payloads.push(random);
        // 超过 32 KiB 窗口的重复片段，覆盖长距离匹配与哈希链截断。
        let pattern: Vec<u8> = (0..1024u32).map(|i| (i * 31 % 251) as u8).collect();
        let mut long_distance = vec![0u8; 40_000];
        long_distance[..1024].copy_from_slice(&pattern);
        long_distance.extend_from_slice(&pattern);
        payloads.push(long_distance);

        for payload in payloads {
            let compressed = gzip_compress(&payload);
            assert_eq!(&compressed[..2], &[0x1f, 0x8b]);
            assert_eq!(compressed[2], 8);
            assert_eq!(
                gzip_decompress(&compressed, payload.len()).unwrap(),
                payload
            );
            if !payload.is_empty() {
                assert!(
                    gzip_decompress(&compressed, payload.len() - 1).is_err(),
                    "超出输出上限时应报错"
                );
            }
        }
    }

    #[test]
    fn gzip_decompresses_externally_generated_stored_fixed_and_dynamic_members() {
        let stored = fixture_stored_gzip();
        let fixed = fixture_fixed_gzip();
        let dynamic = fixture_dynamic_gzip();
        // gzip 头 10 字节之后的首字节：bit0 = BFINAL，bit1..2 = BTYPE。
        assert_eq!((stored[10] >> 1) & 0b11, 0, "stored 块样例");
        assert_eq!((fixed[10] >> 1) & 0b11, 1, "固定 Huffman 块样例");
        assert_eq!((dynamic[10] >> 1) & 0b11, 2, "动态 Huffman 块样例");

        let raw = gzip_decompress(&stored, MAX_SERVERS_BYTES).unwrap();
        assert_eq!(gzip_decompress(&fixed, MAX_SERVERS_BYTES).unwrap(), raw);
        assert_eq!(gzip_decompress(&dynamic, MAX_SERVERS_BYTES).unwrap(), raw);
        assert_eq!(raw.len(), 3185);
        assert_eq!(
            &raw[..11],
            &[
                TAG_COMPOUND,
                0,
                0,
                TAG_LIST,
                0,
                7,
                b's',
                b'e',
                b'r',
                b'v',
                b'e'
            ]
        );
        assert!(gzip_decompress(&dynamic, raw.len() - 1).is_err());
    }

    #[test]
    fn gzip_rejects_corrupted_or_truncated_input() {
        let compressed = gzip_compress(&b"the quick brown fox jumps over the lazy dog".repeat(20));
        assert!(gzip_decompress(&compressed, MAX_SERVERS_BYTES).is_ok());

        let mut bad_crc = compressed.clone();
        let len = bad_crc.len();
        bad_crc[len - 8] ^= 0x01;
        assert!(matches!(
            gzip_decompress(&bad_crc, MAX_SERVERS_BYTES),
            Err(GameSettingsError::InvalidGzip(_))
        ));

        let mut bad_size = compressed.clone();
        let len = bad_size.len();
        bad_size[len - 1] ^= 0x01;
        assert!(gzip_decompress(&bad_size, MAX_SERVERS_BYTES).is_err());

        for cut in [0usize, 1, 5, 10, 15, compressed.len() - 1] {
            assert!(
                gzip_decompress(&compressed[..cut], MAX_SERVERS_BYTES).is_err(),
                "截断到 {cut} 字节应当失败"
            );
        }

        let mut bad_method = compressed.clone();
        bad_method[2] = 9;
        assert!(gzip_decompress(&bad_method, MAX_SERVERS_BYTES).is_err());
        assert!(gzip_decompress(b"not gzip at all", MAX_SERVERS_BYTES).is_err());
        assert!(gzip_decompress(&[], MAX_SERVERS_BYTES).is_err());
    }

    #[test]
    fn nbt_roundtrips_every_tag_type_and_modified_utf8() {
        let mut nested = NbtCompound::new();
        nested.insert("flag", NbtTag::Byte(-1));
        nested.insert("ratio", NbtTag::Float(0.75));
        nested.insert("counts", NbtTag::IntArray(vec![0, -1, i32::MAX]));

        let mut root = NbtCompound::new();
        root.insert("byte", NbtTag::Byte(-5));
        root.insert("short", NbtTag::Short(-1234));
        root.insert("int", NbtTag::Int(-123_456));
        root.insert("long", NbtTag::Long(i64::MIN));
        root.insert("float", NbtTag::Float(-1.5));
        root.insert("double", NbtTag::Double(2.25));
        root.insert("bytes", NbtTag::ByteArray(vec![0, 1, 255]));
        root.insert("string", NbtTag::String("中文 🚀\nNUL\u{0}end".to_string()));
        root.insert("empty", NbtTag::String(String::new()));
        root.insert("ints", NbtTag::List(vec![NbtTag::Int(1), NbtTag::Int(-2)]));
        root.insert("empty_list", NbtTag::List(Vec::new()));
        root.insert(
            "strings",
            NbtTag::List(vec![NbtTag::String("a".into()), NbtTag::String("b".into())]),
        );
        root.insert(
            "compounds",
            NbtTag::List(vec![
                NbtTag::Compound(nested.clone()),
                NbtTag::Compound(nested.clone()),
            ]),
        );
        root.insert("nested", NbtTag::Compound(nested.clone()));
        root.insert("int_array", NbtTag::IntArray(vec![i32::MIN, 0, i32::MAX]));
        root.insert("long_array", NbtTag::LongArray(vec![i64::MIN, 0, i64::MAX]));

        for root_name in ["", "root name"] {
            let encoded = encode_nbt_root(root_name, &root).unwrap();
            let (decoded_name, decoded) = decode_nbt_root(&encoded).unwrap();
            assert_eq!(decoded_name, root_name);
            assert_eq!(decoded, root);
        }

        let encoded = encode_nbt_root("", &root).unwrap();
        // 代理对按 Modified UTF-8 写成两个三字节序列 ED A0 BD ED BA 80，而不是标准 UTF-8 的 F0 9F 9A 80。
        assert!(encoded
            .windows(6)
            .any(|window| window == &b"\xED\xA0\xBD\xED\xBA\x80"[..]));
        assert!(!encoded
            .windows(4)
            .any(|window| window == &b"\xF0\x9F\x9A\x80"[..]));
        // NUL 写成 C0 80。
        assert!(encoded.windows(2).any(|window| window == &b"\xC0\x80"[..]));

        // 空列表编码为元素类型 TAG_End、长度 0。
        let mut empty_list_root = NbtCompound::new();
        empty_list_root.insert("list", NbtTag::List(Vec::new()));
        let encoded = encode_nbt_root("", &empty_list_root).unwrap();
        assert_eq!(
            encoded,
            vec![
                TAG_COMPOUND,
                0,
                0,
                TAG_LIST,
                0,
                4,
                b'l',
                b'i',
                b's',
                b't',
                TAG_END,
                0,
                0,
                0,
                0,
                TAG_END
            ]
        );

        // 同名字段原位替换，保持插入顺序。
        let mut compound = NbtCompound::new();
        assert_eq!(compound.insert("a", NbtTag::Int(1)), None);
        assert_eq!(compound.insert("b", NbtTag::Int(2)), None);
        assert_eq!(compound.insert("a", NbtTag::Int(3)), Some(NbtTag::Int(1)));
        assert_eq!(compound.len(), 2);
        assert_eq!(compound.get("a"), Some(&NbtTag::Int(3)));
        assert_eq!(
            compound.iter().map(|(name, _)| name).collect::<Vec<_>>(),
            ["a", "b"]
        );
        assert_eq!(compound.remove("a"), Some(NbtTag::Int(3)));
        assert_eq!(compound.remove("a"), None);
        assert!(!compound.contains("a"));
        assert!(!compound.is_empty());
        *compound.get_mut("b").unwrap() = NbtTag::Int(9);
        assert_eq!(compound.get("b"), Some(&NbtTag::Int(9)));
    }

    #[test]
    fn nbt_rejects_malformed_input_and_invalid_lists() {
        // 根标签不是 compound。
        assert!(decode_nbt_root(&[TAG_STRING, 0, 0, 0]).is_err());

        let mut root = NbtCompound::new();
        root.insert("a", NbtTag::Int(1));
        let encoded = encode_nbt_root("", &root).unwrap();
        assert!(decode_nbt_root(&encoded[..encoded.len() - 1]).is_err());
        let mut trailing = encoded.clone();
        trailing.push(0);
        assert!(decode_nbt_root(&trailing).is_err());

        // 负数列表长度。
        let raw = [
            TAG_COMPOUND,
            0,
            0,
            TAG_LIST,
            0,
            1,
            b'a',
            TAG_INT,
            0xFF,
            0xFF,
            0xFF,
            0xFF,
            TAG_END,
        ];
        assert!(decode_nbt_root(&raw).is_err());

        // 混合类型列表与超长字符串不能编码。
        let mut bad = NbtCompound::new();
        bad.insert(
            "list",
            NbtTag::List(vec![NbtTag::Int(1), NbtTag::String("x".into())]),
        );
        assert!(encode_nbt_root("", &bad).is_err());
        let mut huge = NbtCompound::new();
        huge.insert("big", NbtTag::String("a".repeat(70_000)));
        assert!(encode_nbt_root("", &huge).is_err());

        // 超过嵌套深度上限的输入应被拒绝而不是栈溢出。
        let mut deep = NbtTag::Compound(NbtCompound::new());
        for _ in 0..(MAX_NBT_DEPTH + 5) {
            let mut parent = NbtCompound::new();
            parent.insert("n", deep);
            deep = NbtTag::Compound(parent);
        }
        let mut deep_root = NbtCompound::new();
        deep_root.insert("n", deep);
        let bytes = encode_nbt_root("", &deep_root).unwrap();
        assert!(decode_nbt_root(&bytes).is_err());
    }

    #[test]
    fn servers_dat_parses_real_gzip_nbt_fixture_and_preserves_unknown_fields() {
        let stored = fixture_stored_gzip();
        let fixed = fixture_fixed_gzip();
        let dynamic = fixture_dynamic_gzip();
        let raw = gzip_decompress(&stored, MAX_SERVERS_BYTES).unwrap();

        let file = ServersFile::from_bytes(&dynamic).unwrap();
        assert_eq!(file.len(), 3);
        let servers = file.servers();
        assert_eq!(servers[0].name, "Hypixel Network");
        assert_eq!(servers[0].address, "mc.hypixel.net");
        let first_icon = servers[0].icon.as_deref().unwrap();
        assert_eq!(first_icon.len(), 900);
        assert!(first_icon
            .chars()
            .all(|ch| ch.is_ascii_alphanumeric() || ch == '+' || ch == '/'));
        assert!(servers[0].accept_textures);
        assert_eq!(servers[0].hidden, Some(false));

        assert_eq!(servers[1].name, "旧版 Legacy");
        assert_eq!(servers[1].address, "127.0.0.1:25566");
        assert_eq!(servers[1].icon, None);
        assert!(!servers[1].accept_textures);
        assert_eq!(servers[1].hidden, None);

        assert_eq!(servers[2].name, "测试 🚀 世界");
        assert_eq!(servers[2].address, "play.example.com");
        let third_icon = servers[2].icon.as_deref().unwrap();
        assert_eq!(third_icon.len(), 1500);
        assert_ne!(third_icon, first_icon);
        assert!(third_icon
            .chars()
            .all(|ch| ch.is_ascii_alphanumeric() || ch == '+' || ch == '/'));
        assert!(servers[2].accept_textures);
        assert_eq!(servers[2].hidden, Some(true));

        // 固定 Huffman、stored、未压缩裸 NBT 与动态 Huffman 样例解析结果一致。
        assert_eq!(ServersFile::from_bytes(&fixed).unwrap().servers(), servers);
        assert_eq!(ServersFile::from_bytes(&stored).unwrap().servers(), servers);
        assert_eq!(ServersFile::from_bytes(&raw).unwrap().servers(), servers);
        assert_eq!(ServersFile::from_bytes(&dynamic).unwrap(), file);
        assert_eq!(
            ServersFile::from_bytes(&file.to_bytes().unwrap()).unwrap(),
            file
        );

        // 根与每条服务器的未知字段在保存后原样保留，字段顺序也不变。
        let saved = file.to_bytes().unwrap();
        assert_eq!(&saved[..2], &[0x1f, 0x8b]);
        let saved_raw = gzip_decompress(&saved, MAX_SERVERS_BYTES).unwrap();
        assert_eq!(
            saved_raw, raw,
            "未修改的样例重新编码后应与原始 NBT 字节一致"
        );

        let (root, raw_servers) = server_compounds(&saved);
        assert_eq!(
            root.iter().map(|(name, _)| name).collect::<Vec<_>>(),
            ["servers", "rootExtra", "rootLong"]
        );
        assert_eq!(root.get("rootLong"), Some(&NbtTag::Long(1_234_567_890_123)));
        let Some(NbtTag::Compound(root_extra)) = root.get("rootExtra") else {
            panic!("rootExtra should be a compound");
        };
        assert_eq!(root_extra.get("version"), Some(&NbtTag::Int(7)));
        assert_eq!(
            root_extra.get("label"),
            Some(&NbtTag::String("根字段保留".into()))
        );
        assert_eq!(
            root_extra.get("bytes"),
            Some(&NbtTag::ByteArray(vec![0, 1, 255]))
        );
        assert_eq!(
            root_extra.get("ints"),
            Some(&NbtTag::IntArray(vec![1, -2, 3]))
        );
        assert_eq!(
            root_extra.get("longs"),
            Some(&NbtTag::LongArray(vec![5, -6, i64::MAX]))
        );
        assert_eq!(root_extra.get("short"), Some(&NbtTag::Short(-1234)));
        assert_eq!(root_extra.get("float"), Some(&NbtTag::Float(0.5)));
        assert_eq!(root_extra.get("double"), Some(&NbtTag::Double(-2.25)));
        assert_eq!(root_extra.get("flag"), Some(&NbtTag::Byte(1)));

        let first = &raw_servers[0];
        assert_eq!(first.get("customLong"), Some(&NbtTag::Long(i64::MIN)));
        assert_eq!(first.get("customShort"), Some(&NbtTag::Short(i16::MIN)));
        assert_eq!(first.get("customDouble"), Some(&NbtTag::Double(1.25)));
        assert_eq!(
            first.get("customBytes"),
            Some(&NbtTag::ByteArray((0..16).collect()))
        );
        let Some(NbtTag::Compound(extra)) = first.get("extra") else {
            panic!("server extra should be a compound");
        };
        assert_eq!(
            extra.get("resourcePack"),
            Some(&NbtTag::String("https://example.invalid/pack.zip".into()))
        );
        let Some(NbtTag::Compound(nested)) = extra.get("nested") else {
            panic!("nested should be a compound");
        };
        assert_eq!(nested.get("flag"), Some(&NbtTag::Byte(-1)));
        assert_eq!(nested.get("ratio"), Some(&NbtTag::Float(0.75)));
        assert_eq!(
            nested.get("counts"),
            Some(&NbtTag::IntArray(vec![0, -1, i32::MAX]))
        );

        let third = &raw_servers[2];
        assert_eq!(
            third.get("note"),
            Some(&NbtTag::String("line1\nline2".into()))
        );
        assert_eq!(
            third.get("nul"),
            Some(&NbtTag::String("nul\0inside".into()))
        );
        let Some(NbtTag::Compound(nested_unknown)) = third.get("nestedUnknown") else {
            panic!("nestedUnknown should be a compound");
        };
        assert_eq!(
            nested_unknown.get("ids"),
            Some(&NbtTag::LongArray(vec![-1, 0, 9_007_199_254_740_993]))
        );
        assert_eq!(nested_unknown.get("level"), Some(&NbtTag::Int(42)));
    }

    #[test]
    fn servers_dat_add_update_remove_and_save_reload() {
        let dir = TempDir::new("servers");
        let path = dir.path().join("servers.dat");
        let mut file = ServersFile::from_bytes(&fixture_dynamic_gzip()).unwrap();

        // 新增：地址不存在时追加到末尾。
        let inserted = ServerEntry {
            name: "新服务器".into(),
            address: "new.example.com:25570".into(),
            icon: Some("iVBORw0KGgoNEW".into()),
            accept_textures: true,
            hidden: Some(true),
        };
        assert!(!file.add_or_update(inserted.clone()));
        assert_eq!(file.len(), 4);
        assert_eq!(file.servers()[3], inserted);
        assert_eq!(file.get("NEW.EXAMPLE.COM:25570"), Some(&inserted));

        // 更新：按地址忽略 ASCII 大小写匹配，原位更新并保留未知字段与原有 hidden。
        assert!(file.add_or_update(ServerEntry {
            name: "Hypixel 更新".into(),
            address: "MC.HYPIXEL.NET".into(),
            icon: None,
            accept_textures: false,
            hidden: None,
        }));
        assert_eq!(file.len(), 4);
        let first = file.get("mc.hypixel.net").unwrap();
        assert_eq!(first.name, "Hypixel 更新");
        assert_eq!(first.address, "MC.HYPIXEL.NET");
        assert!(first.icon.is_none());
        assert!(!first.accept_textures);
        assert_eq!(first.hidden, Some(false));

        // 更新时 hidden 传 None 保留原值；传 Some 写入新值；空 icon 字符串视为无图标。
        assert!(file.add_or_update(ServerEntry {
            name: "改名".into(),
            address: "play.example.com".into(),
            icon: None,
            accept_textures: true,
            hidden: None,
        }));
        let updated = file.get("play.example.com").unwrap();
        assert_eq!(updated.name, "改名");
        assert_eq!(updated.hidden, Some(true));
        assert!(updated.icon.is_none());
        assert!(file.add_or_update(ServerEntry {
            name: "旧版 Legacy".into(),
            address: "127.0.0.1:25566".into(),
            icon: Some(String::new()),
            accept_textures: true,
            hidden: Some(true),
        }));
        let legacy = file.get("127.0.0.1:25566").unwrap();
        assert_eq!(legacy.icon, None);
        assert!(legacy.accept_textures);
        assert_eq!(legacy.hidden, Some(true));

        file.save(&path).unwrap();
        let reloaded = ServersFile::load(&path).unwrap();
        assert_eq!(reloaded, file);
        let names: Vec<String> = fs::read_dir(dir.path())
            .unwrap()
            .map(|entry| entry.unwrap().file_name().to_string_lossy().into_owned())
            .collect();
        assert_eq!(names, ["servers.dat"]);

        let (root, raw_servers) = server_compounds(&fs::read(&path).unwrap());
        assert_eq!(
            root.iter().map(|(name, _)| name).collect::<Vec<_>>(),
            ["servers", "rootExtra", "rootLong"]
        );
        assert_eq!(root.get("rootLong"), Some(&NbtTag::Long(1_234_567_890_123)));
        assert!(matches!(root.get("rootExtra"), Some(NbtTag::Compound(_))));
        assert_eq!(raw_servers.len(), 4);

        let first_raw = &raw_servers[0];
        assert_eq!(
            first_raw.get("name"),
            Some(&NbtTag::String("Hypixel 更新".into()))
        );
        assert_eq!(
            first_raw.get("ip"),
            Some(&NbtTag::String("MC.HYPIXEL.NET".into()))
        );
        assert!(!first_raw.contains("icon"));
        assert_eq!(first_raw.get("acceptTextures"), Some(&NbtTag::Byte(0)));
        assert_eq!(first_raw.get("hidden"), Some(&NbtTag::Byte(0)));
        assert!(first_raw.contains("extra"), "更新不应丢掉未知字段");
        assert!(first_raw.contains("customLong"));
        assert_eq!(
            first_raw.iter().map(|(name, _)| name).collect::<Vec<_>>(),
            [
                "name",
                "ip",
                "acceptTextures",
                "hidden",
                "extra",
                "customLong",
                "customDouble",
                "customShort",
                "customBytes"
            ]
        );

        let legacy_raw = &raw_servers[1];
        assert_eq!(legacy_raw.get("hidden"), Some(&NbtTag::Byte(1)));
        assert_eq!(legacy_raw.get("acceptTextures"), Some(&NbtTag::Byte(1)));
        assert!(!legacy_raw.contains("icon"));
        assert_eq!(
            legacy_raw.get("legacyTag"),
            Some(&NbtTag::String("旧格式保留".into()))
        );

        let renamed_raw = &raw_servers[2];
        assert_eq!(renamed_raw.get("hidden"), Some(&NbtTag::Byte(1)));
        assert!(!renamed_raw.contains("icon"));
        assert!(renamed_raw.contains("note"));
        assert!(renamed_raw.contains("nul"));
        assert!(renamed_raw.contains("nestedUnknown"));

        let new_raw = &raw_servers[3];
        assert_eq!(
            new_raw.get("name"),
            Some(&NbtTag::String("新服务器".into()))
        );
        assert_eq!(
            new_raw.get("icon"),
            Some(&NbtTag::String("iVBORw0KGgoNEW".into()))
        );
        assert_eq!(new_raw.get("acceptTextures"), Some(&NbtTag::Byte(1)));
        assert_eq!(new_raw.get("hidden"), Some(&NbtTag::Byte(1)));

        // 删除：忽略大小写，写回磁盘后重新读取。
        assert!(file.remove("MC.HYPIXEL.NET"));
        assert!(file.get("mc.hypixel.net").is_none());
        assert_eq!(file.len(), 3);
        assert!(!file.remove("mc.hypixel.net"));
        // 尚未保存时磁盘仍是 4 条。
        assert_eq!(ServersFile::load(&path).unwrap().len(), 4);
        file.save(&path).unwrap();
        let reloaded = ServersFile::load(&path).unwrap();
        assert_eq!(reloaded, file);
        assert_eq!(reloaded.len(), 3);
        assert_eq!(reloaded.servers()[0].name, "旧版 Legacy");
        let (root, raw_servers) = server_compounds(&fs::read(&path).unwrap());
        assert!(root.contains("rootExtra"));
        assert!(root.contains("rootLong"));
        assert_eq!(raw_servers.len(), 3);
        assert!(raw_servers
            .iter()
            .all(|server| server.get("name") != Some(&NbtTag::String("Hypixel 更新".into()))));

        // clear 只清空服务器列表，根字段仍保留。
        file.clear();
        assert!(file.is_empty());
        file.save(&path).unwrap();
        let cleared = ServersFile::load(&path).unwrap();
        assert!(cleared.is_empty());
        let (root, raw_servers) = server_compounds(&fs::read(&path).unwrap());
        assert!(raw_servers.is_empty());
        assert!(root.contains("rootExtra"));
        assert_eq!(root.get("rootLong"), Some(&NbtTag::Long(1_234_567_890_123)));

        // 空配置也能保存并重新读取。
        let empty_path = dir.path().join("empty").join("servers.dat");
        let mut empty = ServersFile::new();
        assert!(!empty.add_or_update(ServerEntry {
            name: "Only".into(),
            address: "only.example.com".into(),
            ..Default::default()
        }));
        empty.save(&empty_path).unwrap();
        let loaded = ServersFile::load(&empty_path).unwrap();
        assert_eq!(loaded.len(), 1);
        assert_eq!(loaded.servers()[0].name, "Only");
        assert_eq!(loaded.servers()[0].hidden, None);
        assert_eq!(loaded.servers()[0].icon, None);
    }

    #[test]
    fn servers_dat_removes_all_duplicate_addresses_and_handles_missing_fields() {
        let mut first = NbtCompound::new();
        first.insert("name", NbtTag::String("A".into()));
        first.insert("ip", NbtTag::String("dup.example.com".into()));
        let mut second = NbtCompound::new();
        second.insert("name", NbtTag::String("B".into()));
        second.insert("ip", NbtTag::String("DUP.EXAMPLE.COM".into()));
        second.insert("acceptTextures", NbtTag::Byte(1));
        let mut empty_server = NbtCompound::new();
        empty_server.insert("extra", NbtTag::Int(5));

        let mut root = NbtCompound::new();
        root.insert(
            "servers",
            NbtTag::List(vec![
                NbtTag::Compound(first),
                NbtTag::Compound(second),
                NbtTag::Compound(empty_server),
            ]),
        );
        let raw = encode_nbt_root("", &root).unwrap();
        let gzip = gzip_compress(&raw);
        let mut file = ServersFile::from_bytes(&gzip).unwrap();
        assert_eq!(file.len(), 3);
        assert_eq!(file.servers()[0].name, "A");
        assert!(!file.servers()[0].accept_textures);
        assert_eq!(file.servers()[1].name, "B");
        assert!(file.servers()[1].accept_textures);
        // 缺少 name/ip 的条目读取为空字符串，未知字段仍保留。
        assert_eq!(file.servers()[2].name, "");
        assert_eq!(file.servers()[2].address, "");

        assert!(file.remove("dup.example.com"));
        assert_eq!(file.len(), 1);
        assert_eq!(file.servers()[0].address, "");
        let saved = file.to_bytes().unwrap();
        let (_, raw_servers) = server_compounds(&saved);
        assert_eq!(raw_servers.len(), 1);
        assert_eq!(raw_servers[0].get("extra"), Some(&NbtTag::Int(5)));
        assert!(!file.remove("dup.example.com"));
    }

    #[test]
    fn servers_dat_rejects_invalid_structures() {
        // 损坏的 gzip。
        let mut corrupted = fixture_dynamic_gzip();
        let last = corrupted.len() - 5;
        corrupted[last] ^= 0xFF;
        assert!(matches!(
            ServersFile::from_bytes(&corrupted),
            Err(GameSettingsError::InvalidGzip(_))
        ));

        // 合法 gzip，但 servers 字段不是列表。
        let mut root = NbtCompound::new();
        root.insert("servers", NbtTag::String("oops".into()));
        let bytes = gzip_compress(&encode_nbt_root("", &root).unwrap());
        assert!(matches!(
            ServersFile::from_bytes(&bytes),
            Err(GameSettingsError::InvalidServers(_))
        ));

        // servers 列表元素不是 compound。
        let mut root = NbtCompound::new();
        root.insert(
            "servers",
            NbtTag::List(vec![NbtTag::String("not a compound".into())]),
        );
        let bytes = gzip_compress(&encode_nbt_root("", &root).unwrap());
        assert!(matches!(
            ServersFile::from_bytes(&bytes),
            Err(GameSettingsError::InvalidServers(_))
        ));

        // name / ip / acceptTextures 类型错误。
        for (field, tag) in [
            ("name", NbtTag::Int(1)),
            ("ip", NbtTag::Int(1)),
            ("icon", NbtTag::Int(1)),
            ("acceptTextures", NbtTag::String("yes".into())),
        ] {
            let mut server = NbtCompound::new();
            server.insert("name", NbtTag::String("ok".into()));
            server.insert("ip", NbtTag::String("ok.example.com".into()));
            server.insert(field, tag);
            let mut root = NbtCompound::new();
            root.insert("servers", NbtTag::List(vec![NbtTag::Compound(server)]));
            let bytes = gzip_compress(&encode_nbt_root("", &root).unwrap());
            assert!(
                matches!(
                    ServersFile::from_bytes(&bytes),
                    Err(GameSettingsError::InvalidServers(_))
                ),
                "字段 {field} 类型错误应被拒绝"
            );
        }

        // 非数值 hidden 按未知字段保留，读取为 None。
        let mut server = NbtCompound::new();
        server.insert("name", NbtTag::String("odd".into()));
        server.insert("ip", NbtTag::String("odd.example.com".into()));
        server.insert("hidden", NbtTag::String("weird".into()));
        let mut root = NbtCompound::new();
        root.insert("servers", NbtTag::List(vec![NbtTag::Compound(server)]));
        let bytes = gzip_compress(&encode_nbt_root("", &root).unwrap());
        let file = ServersFile::from_bytes(&bytes).unwrap();
        assert_eq!(file.servers()[0].hidden, None);
        let (_, raw_servers) = server_compounds(&file.to_bytes().unwrap());
        assert_eq!(
            raw_servers[0].get("hidden"),
            Some(&NbtTag::String("weird".into()))
        );

        // 缺少 servers 字段：视为空列表，根字段保留。
        let mut root = NbtCompound::new();
        root.insert("other", NbtTag::Int(1));
        let bytes = gzip_compress(&encode_nbt_root("root", &root).unwrap());
        let mut file = ServersFile::from_bytes(&bytes).unwrap();
        assert!(file.is_empty());
        assert!(!file.add_or_update(ServerEntry {
            name: "Added".into(),
            address: "added.example.com".into(),
            ..Default::default()
        }));
        let (root_name, root) = decode_nbt_root(
            &gzip_decompress(&file.to_bytes().unwrap(), MAX_SERVERS_BYTES).unwrap(),
        )
        .unwrap();
        assert_eq!(root_name, "root");
        assert_eq!(root.get("other"), Some(&NbtTag::Int(1)));
        assert!(root.contains("servers"));
        // 清空后缺少 servers 字段的根仍保留其它字段。
        file.clear();
        let (_, root) = decode_nbt_root(
            &gzip_decompress(&file.to_bytes().unwrap(), MAX_SERVERS_BYTES).unwrap(),
        )
        .unwrap();
        assert_eq!(root.get("other"), Some(&NbtTag::Int(1)));

        // 裸字节既不是 gzip 也不是合法 NBT。
        assert!(matches!(
            ServersFile::from_bytes(b"plain garbage"),
            Err(GameSettingsError::InvalidNbt(_))
        ));
        assert!(ServersFile::from_bytes(&[]).is_err());
    }

    #[test]
    fn dto_serde_uses_camel_case_and_defaults() {
        let entry = ServerEntry {
            name: "A".into(),
            address: "a.example.com".into(),
            icon: Some("icon".into()),
            accept_textures: true,
            hidden: Some(true),
        };
        assert_eq!(
            serde_json::to_value(&entry).unwrap(),
            json!({
                "name": "A",
                "address": "a.example.com",
                "icon": "icon",
                "acceptTextures": true,
                "hidden": true
            })
        );
        let minimal: ServerEntry =
            serde_json::from_value(json!({"name": "B", "address": "b.example.com"})).unwrap();
        assert_eq!(
            minimal,
            ServerEntry {
                name: "B".into(),
                address: "b.example.com".into(),
                icon: None,
                accept_textures: false,
                hidden: None,
            }
        );
        assert_eq!(
            serde_json::to_value(OptionEntry {
                key: "fov".into(),
                value: "0.5".into(),
            })
            .unwrap(),
            json!({"key": "fov", "value": "0.5"})
        );
        let lan = LanServer {
            motd: "World".into(),
            address: "192.168.1.2".into(),
            port: 25565,
            display_address: "192.168.1.2:25565".into(),
        };
        assert_eq!(
            serde_json::to_value(&lan).unwrap(),
            json!({
                "motd": "World",
                "address": "192.168.1.2",
                "port": 25565,
                "displayAddress": "192.168.1.2:25565"
            })
        );
        let decoded: LanServer = serde_json::from_value(json!({
            "motd": "World",
            "address": "192.168.1.2",
            "port": 25565,
            "displayAddress": "192.168.1.2:25565"
        }))
        .unwrap();
        assert_eq!(decoded, lan);
    }

    #[test]
    fn lan_broadcast_parses_motd_port_and_source_ip() {
        let parsed = parse_lan_broadcast(
            b"[MOTD]A Minecraft Server[/MOTD][AD]25565[/AD]\0",
            "192.168.1.20",
        )
        .unwrap();
        assert_eq!(parsed.motd, "A Minecraft Server");
        assert_eq!(parsed.port, 25565);
        assert_eq!(parsed.address, "192.168.1.20");
        assert_eq!(parsed.display_address, "192.168.1.20:25565");

        let colored = parse_lan_broadcast(
            "[MOTD]§aSteve 的 §l世界: 1.21[/MOTD][AD] 25566 [/AD]".as_bytes(),
            "10.0.0.5",
        )
        .unwrap();
        assert_eq!(colored.motd, "§aSteve 的 §l世界: 1.21");
        assert_eq!(colored.port, 25566);
        assert_eq!(colored.display_address, "10.0.0.5:25566");

        // 标签顺序不固定、前后有多余文本也能解析。
        let reordered = parse_lan_broadcast(
            b"[AD]1234[/AD]prefix [MOTD]No Motd Order[/MOTD] suffix",
            "10.0.0.6",
        )
        .unwrap();
        assert_eq!(reordered.motd, "No Motd Order");
        assert_eq!(reordered.port, 1234);

        // 缺少 MOTD 时沿用参考实现的占位文案。
        let missing_motd = parse_lan_broadcast(b"[AD]25565[/AD]", "10.0.0.7").unwrap();
        assert_eq!(missing_motd.motd, "missing no");
        let empty_motd = parse_lan_broadcast(b"[MOTD][/MOTD][AD]1[/AD]", "10.0.0.8").unwrap();
        assert_eq!(empty_motd.motd, "");

        assert_eq!(parse_lan_broadcast(b"garbage", "127.0.0.1"), None);
        assert_eq!(parse_lan_broadcast(b"[MOTD]x[/MOTD]", "127.0.0.1"), None);
        assert_eq!(
            parse_lan_broadcast(b"[MOTD]x[/MOTD][AD][/AD]", "127.0.0.1"),
            None
        );
        assert_eq!(
            parse_lan_broadcast(b"[MOTD]x[/MOTD][AD]0[/AD]", "127.0.0.1"),
            None
        );
        assert_eq!(
            parse_lan_broadcast(b"[MOTD]x[/MOTD][AD]65536[/AD]", "127.0.0.1"),
            None
        );
        assert_eq!(
            parse_lan_broadcast(b"[MOTD]x[/MOTD][AD]-1[/AD]", "127.0.0.1"),
            None
        );
        assert_eq!(
            parse_lan_broadcast(b"[MOTD]x[/MOTD][AD]abc[/AD]", "127.0.0.1"),
            None
        );
        assert_eq!(
            parse_lan_broadcast(b"[MOTD]x[/MOTD][AD]25565[/AD]", ""),
            None
        );
        assert_eq!(
            parse_lan_broadcast(b"[MOTD]x[/MOTD][AD]25565[/AD]", "   "),
            None
        );
        assert_eq!(parse_lan_broadcast(b"", "127.0.0.1"), None);

        let ipv6 = parse_lan_broadcast(b"[MOTD]Six[/MOTD][AD]1234[/AD]", "fe80::1").unwrap();
        assert_eq!(ipv6.address, "fe80::1");
        assert_eq!(ipv6.display_address, "[fe80::1]:1234");
    }

    #[test]
    fn lan_listener_receives_local_datagrams_and_deduplicates() {
        let socket = UdpSocket::bind((Ipv4Addr::LOCALHOST, 0)).unwrap();
        let port = socket.local_addr().unwrap().port();
        let sender = std::thread::spawn(move || {
            let client = UdpSocket::bind((Ipv4Addr::LOCALHOST, 0)).unwrap();
            std::thread::sleep(Duration::from_millis(40));
            client
                .send_to(b"not a minecraft announcement", (Ipv4Addr::LOCALHOST, port))
                .unwrap();
            let first = b"[MOTD]Local World[/MOTD][AD]25565[/AD]";
            client.send_to(first, (Ipv4Addr::LOCALHOST, port)).unwrap();
            client.send_to(first, (Ipv4Addr::LOCALHOST, port)).unwrap();
            let second = b"[MOTD]Second World[/MOTD][AD]25566[/AD]";
            client.send_to(second, (Ipv4Addr::LOCALHOST, port)).unwrap();
            client.send_to(second, (Ipv4Addr::LOCALHOST, port)).unwrap();
        });
        let found = listen_lan_servers(&socket, Duration::from_millis(800), Some(2)).unwrap();
        sender.join().unwrap();
        assert_eq!(found.len(), 2);
        assert_eq!(found[0].motd, "Local World");
        assert_eq!(found[0].port, 25565);
        assert_eq!(found[0].address, "127.0.0.1");
        assert_eq!(found[0].display_address, "127.0.0.1:25565");
        assert_eq!(found[1].motd, "Second World");
        assert_eq!(found[1].port, 25566);
    }

    #[test]
    fn lan_listener_honours_timeout_and_zero_stop_limit() {
        let socket = UdpSocket::bind((Ipv4Addr::LOCALHOST, 0)).unwrap();
        let start = Instant::now();
        let found = listen_lan_servers(&socket, Duration::from_millis(120), None).unwrap();
        assert!(found.is_empty());
        assert!(start.elapsed() >= Duration::from_millis(100));
        assert!(start.elapsed() < Duration::from_secs(3));

        let start = Instant::now();
        assert!(listen_lan_servers(&socket, Duration::from_secs(5), Some(0))
            .unwrap()
            .is_empty());
        assert!(start.elapsed() < Duration::from_millis(500));

        let start = Instant::now();
        assert!(listen_lan_servers(&socket, Duration::ZERO, None)
            .unwrap()
            .is_empty());
        assert!(start.elapsed() < Duration::from_millis(500));
    }

    #[test]
    #[ignore = "绑定固定端口 4445 并依赖本机回环/组播网络，按需手动运行"]
    fn discover_lan_servers_end_to_end_on_fixed_port() {
        let sender = std::thread::spawn(|| {
            std::thread::sleep(Duration::from_millis(150));
            let client = UdpSocket::bind((Ipv4Addr::LOCALHOST, 0)).unwrap();
            client
                .send_to(
                    b"[MOTD]Fixed Port World[/MOTD][AD]25567[/AD]",
                    (Ipv4Addr::LOCALHOST, LAN_PORT),
                )
                .unwrap();
        });
        let found = discover_lan_servers(Duration::from_millis(700)).unwrap();
        sender.join().unwrap();
        assert!(found
            .iter()
            .any(|server| server.motd == "Fixed Port World" && server.port == 25567));
    }
}
