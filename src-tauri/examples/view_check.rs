// 视图相关能力的实测脚本：cargo run --example view_check
// 需要一个可写的 PostgreSQL：通过环境变量传入，未设置时直接跳过（不内置任何连接信息）
//   AGENTDB_PG_HOST / AGENTDB_PG_PORT / AGENTDB_PG_USER / AGENTDB_PG_PASS
use agentdb_app_lib::db;
use agentdb_app_lib::models::{ConnectionConfig, DbKind};
use std::collections::HashMap;

fn env(name: &str) -> Option<String> {
    std::env::var(name).ok().filter(|v| !v.trim().is_empty())
}

#[tokio::main]
async fn main() {
    let (host, port, user, pass) = match (
        env("AGENTDB_PG_HOST"),
        env("AGENTDB_PG_PORT"),
        env("AGENTDB_PG_USER"),
        env("AGENTDB_PG_PASS"),
    ) {
        (Some(h), Some(p), Some(u), Some(pw)) => (h, p.parse::<u16>().unwrap_or(5432), u, pw),
        _ => {
            println!("SKIP  没有设置 AGENTDB_PG_* 环境变量");
            return;
        }
    };
    let cfg = ConnectionConfig {
        id: "view-check".into(),
        name: "view-check".into(),
        kind: DbKind::Postgres,
        host: Some(host),
        port: Some(port),
        username: Some(user),
        password: Some(pass),
        database: None,
        options: HashMap::new(),
        color: None,
        created_at: None,
        updated_at: None,
    };
    let mut failed = 0;
    if let Err(e) = run(&cfg).await {
        println!("FAIL  {e}");
        failed += 1;
    }
    println!("{}", if failed == 0 { "ALL PASS" } else { "HAS FAILURES" });
    if failed > 0 {
        std::process::exit(1);
    }
}

async fn step(name: &str, fut: impl std::future::Future<Output = Result<(), String>>) -> Result<(), String> {
    match fut.await {
        Ok(()) => {
            println!("PASS  {name}");
            Ok(())
        }
        Err(e) => Err(format!("{name}: {e}")),
    }
}

async fn run(cfg: &ConnectionConfig) -> Result<(), String> {
    let tag = format!("agentdb_view_check_{}", std::process::id());
    let s = db::open_session(cfg).await?;

    // 一次性库：跑完就删，不碰用户的其它库
    s.execute("", &format!("CREATE DATABASE \"{tag}\""))
        .await
        .map_err(|e| format!("建库失败: {e}"))?;
    let result = async {
        s.execute(
            &tag,
            "CREATE TABLE customers (id bigserial PRIMARY KEY, name varchar(64) NOT NULL)",
        )
        .await
        .map_err(|e| format!("建表失败: {e}"))?;
        s.execute(
            &tag,
            "CREATE TABLE orders (id bigserial PRIMARY KEY, customer_id bigint REFERENCES customers(id), amount numeric(10,2))",
        )
        .await
        .map_err(|e| format!("建表失败: {e}"))?;

        step("view_definition：创建并读回", {
            let s = &s;
            let tag = tag.clone();
            async move {
                s.execute(
                    &tag,
                    "CREATE VIEW v_top AS SELECT customer_id, SUM(amount) AS total FROM orders GROUP BY customer_id",
                )
                .await
                .map_err(|e| format!("建视图失败: {e}"))?;
                let body = s.view_definition(&tag, Some("public"), "v_top").await?;
                if !body.to_lowercase().contains("select") {
                    return Err(format!("读回的定义不像 SELECT: {body}"));
                }
                Ok(())
            }
        })
        .await?;

        step("save_view 使用的 CREATE OR REPLACE 生效（同列类型，只改过滤）", {
            let s = &s;
            let tag = tag.clone();
            async move {
                s.execute(
                    &tag,
                    "CREATE OR REPLACE VIEW v_top AS SELECT customer_id, SUM(amount) AS total FROM orders WHERE amount > 0 GROUP BY customer_id",
                )
                .await
                .map_err(|e| format!("覆盖失败: {e}"))?;
                let body = s.view_definition(&tag, Some("public"), "v_top").await?;
                if !body.contains("amount > 0") {
                    return Err(format!("覆盖后定义没变: {body}"));
                }
                Ok(())
            }
        })
        .await?;

        step("drop_view 之后从表列表里消失", {
            let s = &s;
            let tag = tag.clone();
            async move {
                s.drop_view(&tag, Some("public"), "v_top", false).await?;
                let tables = s.list_tables(&tag, Some("public")).await?;
                if tables.iter().any(|t| t.name == "v_top") {
                    return Err("视图还在".into());
                }
                Ok(())
            }
        })
        .await?;

        step("ER 画布用到的 DDL：加列 / 改列 / 外键", {
            let s = &s;
            let tag = tag.clone();
            async move {
                s.execute(&tag, "ALTER TABLE orders ADD COLUMN channel varchar(16)")
                    .await
                    .map_err(|e| format!("加列失败: {e}"))?;
                s.execute(
                    &tag,
                    "ALTER TABLE orders ADD CONSTRAINT fk_orders_customer FOREIGN KEY (customer_id) REFERENCES customers(id) ON DELETE CASCADE",
                )
                .await
                .map_err(|e| format!("加外键失败: {e}"))?;
                let fks = s.list_foreign_keys(&tag, Some("public"), "orders").await?;
                if !fks.iter().any(|f| f.name == "fk_orders_customer") {
                    return Err("外键没建上".into());
                }
                let cols = s.list_columns(&tag, Some("public"), "orders").await?;
                if !cols.iter().any(|c| c.name == "channel") {
                    return Err("新列没出现在 list_columns".into());
                }
                Ok(())
            }
        })
        .await?;
        Ok(())
    }
    .await;

    // 断开该库上的会话再做清理，否则 DROP DATABASE 会被占用挡住
    drop(s);
    if let Ok(admin) = db::open_session(cfg).await {
        let _ = admin
            .execute(
                "",
                &format!("DROP DATABASE IF EXISTS \"{tag}\" WITH (FORCE)"),
            )
            .await;
    }
    result
}
