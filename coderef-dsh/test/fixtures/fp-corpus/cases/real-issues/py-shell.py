import subprocess


def run(cmd):
    # 外部输入进 shell=True：真风险，不是误报
    return subprocess.run(cmd, shell=True, check=False)
