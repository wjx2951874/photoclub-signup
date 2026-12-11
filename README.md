# 摄影社招新报名系统

一个零依赖的招新报名站。学生输入学号，后端查名单，**名单外的进不来，同一个学号只能报一次**。

部署只需要 Node.js 18+ 和一条命令，不用 `npm install`，不会卡在编译原生模块上。

## 为什么不用问卷星

问卷星的「学号当密码」「按名单拦截」全部锁在 2999 元/年的企业版后面，免费版只能靠自觉和白名单列表硬凑。这套东西就是把你想要的那部分逻辑自己实现，跑在自己的香港服务器上。

## 目录结构

```
photoclub-signup/
├── server.js                 后端，全部逻辑在这
├── config.example.json       配置模板（首次运行自动复制成 config.json）
├── public/
│   ├── index.html            报名页（学生看到的）
│   └── admin.html            后台（你看名单的）
├── data/
│   ├── whitelist.sample.csv  名单样例（8 条假数据）
│   ├── whitelist.csv         真实名单（本地生成，不进 git）
│   ├── answers.jsonl         答卷数据（不进 git）
│   └── uploads/              作品图片
├── deploy.sh                 一键部署
└── nginx.conf.example        域名 + HTTPS 配置
```

## 本地先试一下

```bash
node server.js
# 打开 http://127.0.0.1:3000
# 后台 http://127.0.0.1:3000/admin  口令见 config.json
```

用样例名单里的 `20260101` 试着报一次，再随便输个 `99999999`，应该会被拦住。

## 部署到香港服务器

把整个目录传上去。用 `scp` 或者先推到 GitHub 再 `git clone`：

```bash
# 在服务器上
cd photoclub-signup
sudo bash deploy.sh
```

脚本会：检查/安装 Node → 复制到 `/opt/photoclub-signup` → 注册成开机自启服务 → 启动。

跑完你会看到报名地址。**记得去安全组放行 3000 端口。**

## 名单怎么准备（最重要一步）

用 Excel 整理成三列，**第一行是表头，其余每行一个人**：

| 学号 | 姓名 | 班级 |
|---|---|---|
| 20260101 | 张伟 | 1班 |
| 20260102 | 李娜 | 1班 |

另存为 CSV，重命名为 `whitelist.csv`，放进 `data/` 目录。

几个坑：

- **学号列必须存成文本**，不然 Excel 会吃掉前导零，或者导成 `20260101.0`。程序已经会自动洗掉 `.0`，但前导零丢了没法救。
- 姓名和班级**不能有逗号**，有的话整行会被切错列。
- 改完名单**不用重启**，下一次校验时自动重新读。
- 名单里没有的人，一律进不来。这是这套系统唯一的门。

**这份名单是学籍信息，别传群、别传 GitHub。** 仓库里 `.gitignore` 已经把 `data/whitelist.csv` 排除了。

## 用域名 + HTTPS

1. 域名 A 记录直接填香港服务器的 IP

   ⚠️ **千万不要开 Cloudflare 的橙色代理（小云）**，一定要选「仅 DNS / DNS only」的灰色云。开了代理等于又回到被墙、被限速的老路上，走香港就没意义了。

2. 装 Nginx，把 `nginx.conf.example` 改成你的域名，放到 `/etc/nginx/conf.d/`
3. `sudo nginx -t && sudo systemctl reload nginx`
4. `sudo certbot --nginx -d 你的域名` 自动签 HTTPS 证书

有了域名以后，学生扫二维码打开就是 `https://xxx.com`，比 `http://IP:3000` 体面得多。

## 挂在子路径下（例如 school.handemu.com/photoclub/）

页面里所有接口都用相对路径，所以挂在任意前缀下都能跑。用 Caddy 的话追加一个站点即可：

```caddy
school.handemu.com {
    encode zstd gzip
    redir /photoclub /photoclub/ 301
    redir / /photoclub/ 302

    handle_path /photoclub/* {
        reverse_proxy 172.19.0.1:3000   # 容器内访问宿主机，换成你自己的网桥网关
    }
}
```

`handle_path` 会把 `/photoclub` 前缀剥掉再转给 Node，所以后端完全不用知道自己被挂在子目录下。

**一个很容易踩的坑**：如果 Caddyfile 是以 `:ro` 方式单文件挂载进容器的，宿主机上用「替换文件」的方式编辑（`mv`、编辑器另存、某些 vim 配置）会产生新的 inode，而容器仍然绑定在旧文件上——表现就是**改完了不生效，`caddy reload` 还提示 config is unchanged**。

判断方法：对比两边 inode

```bash
stat -c %i /path/Caddyfile
docker exec 容器名 stat -c %i /etc/caddy/Caddyfile
```

不一致就说明容器读的不是你改的那份。解决办法是 `docker restart 容器名` 让挂载重新解析（会有几秒中断），或者改成挂载整个目录而不是单个文件。

## 后台怎么用

打开 `/admin`，输 `config.json` 里的 `adminPassword`。

- 看名单：谁报了、什么设备、想学什么、面试时段、作品缩略图
- 导出 CSV：用 Excel 打开，中文不乱码，直接按「想学」排序分组面试
- 关停报名：一键停掉，学生再打开会看到「报名已截止」

## 常见问题

**学生说打不开**
先确认安全组放行了端口；用域名的话确认没开 Cloudflare 代理；再确认 `systemctl status photoclub-signup` 是 active。

**改了名单没生效**
检查文件是不是真的叫 `whitelist.csv`（不是 `.txt` 或 `.csv.csv`），以及表头有没有被当成一条数据。

**图片传不上去**
前端会自动压到 800KB 以内。如果还是失败，检查 `config.json` 里的 `maxPhotoKB`，以及 Nginx 的 `client_max_body_size`。

**数据会不会丢**
答卷每次提交都是追加写入 `data/answers.jsonl`，不会覆盖。备份就备份这一个文件加 `uploads/` 目录。

**重启后数据还在吗**
在。`/opt/photoclub-signup/data/` 是持久化的，重新 `deploy.sh` 也不会覆盖已有答卷和名单。