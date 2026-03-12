# ARM LiveWatch

VS Code 插件 —— 实时监视 ARM Cortex-M 单片机变量，类似 Keil 的 Live Watch 功能。

通过 OpenOCD TCL 接口直接读取 MCU 内存，无需暂停程序运行。

## 支持的芯片

支持所有 OpenOCD 支持的 **ARM Cortex-M** 系列芯片：

| 厂商 | 芯片系列 |
|------|----------|
| ST | STM32F0/F1/F2/F3/F4/F7/H7/G0/G4/L0/L1/L4/U5/C0 |
| GigaDevice | GD32F1/F3/F4/E5 |
| NXP | LPC1xxx, LPC4xxx, i.MX RT |
| TI | TM4C, CC26xx, CC32xx |
| Nordic | nRF51/nRF52/nRF53 |
| Microchip | SAM D/E/L/C, SAM3/4, ATSAM |
| WCH | CH32V (需 RISC-V GDB) |
| Espressif | ESP32-C3 (RISC-V, 需对应 GDB) |

> 原则：只要你的芯片能用 OpenOCD 连接 + 有 `arm-none-eabi-gdb`，就能用。

## 功能

- **实时变量监视** —— 不暂停 CPU，持续读取 SRAM 中的变量值
- **结构体展开** —— 自动解析 struct/class 的成员，支持嵌套和数组
- **枚举名显示** —— 自动将枚举值映射为枚举成员名
- **指针链跟踪** —— 支持 `ptr->field` 表达式，自动解引用
- **值写入** —— 双击值可直接修改 MCU 内存
- **多种格式** —— 右键切换 Auto/Hex/Decimal/Float/Binary 显示
- **自动检测** —— 自动从 `launch.json` 或 `build/` 目录查找 ELF 文件
- **自动重连** —— 断开后自动尝试重新连接 OpenOCD
- **值变化高亮** —— 值发生变化时黄色闪烁提示

## 前置条件

1. **arm-none-eabi-gdb** —— 用于解析 ELF 中的 DWARF 调试信息
2. **OpenOCD** —— 运行中，TCL 端口默认 6666

## 快速开始

1. 安装插件
2. 启动 OpenOCD 连接你的开发板
3. 打开 VS Code 底部面板，找到 **ARM LiveWatch** 标签
4. 在输入框输入变量名，回车即可监视

ELF 文件会自动从 `launch.json` 的 cortex-debug 配置或 `build/` 目录中检测。

## 设置

| 设置项 | 默认值 | 说明 |
|--------|--------|------|
| `livewatch.elfPath` | (auto) | ELF 文件路径，留空自动检测 |
| `livewatch.gdbPath` | `arm-none-eabi-gdb` | GDB 可执行文件路径 |
| `livewatch.openocdHost` | `127.0.0.1` | OpenOCD TCL 主机 |
| `livewatch.openocdPort` | `6666` | OpenOCD TCL 端口 |
| `livewatch.pollInterval` | `200` | 轮询间隔 (ms)，范围 50-5000 |

## 使用技巧

- 输入全局变量名如 `speed_pid`、`imu_data`
- 支持结构体成员表达式如 `motor.output`
- 支持指针解引用如 `ins_topic.data_->euler`
- 右键行可切换显示格式或删除监视
- 按 `Delete` 键删除选中的监视项

## 工作原理

```
┌─────────────┐     TCL:6666     ┌─────────┐     SWD/JTAG     ┌─────┐
│  VS Code    │ ◄──────────────► │ OpenOCD │ ◄────────────────► │ MCU │
│  ARM        │   mdw/mww        │         │                    │     │
│  LiveWatch  │                  └─────────┘                    └─────┘
└──────┬──────┘
       │ -batch
       ▼
┌─────────────┐
│ arm-none-   │  解析 ELF/DWARF:
│ eabi-gdb    │  变量地址 + 类型 + 结构体布局
└─────────────┘
```

1. **符号解析**：通过 `arm-none-eabi-gdb -batch` 读取 ELF 文件中的 DWARF 信息，获取变量地址和类型布局
2. **内存读取**：通过 OpenOCD TCL 接口 (`mdw` 命令) 实时读取 MCU SRAM
3. **值格式化**：根据类型信息（float/int/enum/bool）格式化显示

## License

MIT
